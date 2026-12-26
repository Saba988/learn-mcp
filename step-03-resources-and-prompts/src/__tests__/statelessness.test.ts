import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../index";

// Shape of the JSON-RPC response body returned by the MCP handler.
// Cast the parsed JSON to this so we can inspect fields without `any`.
type ToolContent = { type: string; text?: string };

type ToolDefinition = {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
};

type RpcResult = {
  content?: ToolContent[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  tools?: ToolDefinition[];
  resourceTemplates?: Array<{ uriTemplate?: string; name?: string; description?: string; mimeType?: string }>;
  contents?: Array<{ uri?: string; mimeType?: string; text?: string }>;
  prompts?: Array<{ name?: string; title?: string; description?: string; arguments?: unknown }>;
  messages?: Array<{ role?: string; content?: { type?: string; text?: string } }>;
};

type RpcResponse = {
  jsonrpc: string;
  id: number;
  result?: RpcResult;
  error?: { code: number; message: string; data?: unknown };
};

type NoteShape = {
  id: string;
  title: string;
  content: string;
  createdAt: string;
};

type NoteSummaryShape = {
  id: string;
  title: string;
  createdAt: string;
};

// Minimal mock execution context for the Workers fetch handler. The handler
// only calls waitUntil / passThroughOnException in error paths, so a stub is
// enough for these tests.
const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
  abort: () => {},
} as unknown as ExecutionContext;

function rpcRequest(
  method: string,
  params: Record<string, unknown>,
  id: number
): Request {
  return new Request("http://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params,
    }),
  });
}

function toolCallRequest(
  name: string,
  args: Record<string, unknown>,
  id: number
): Request {
  return rpcRequest("tools/call", { name, arguments: args }, id);
}

// The SDK's Streamable HTTP transport may respond with text/event-stream
// (SSE) or plain JSON. Parse either form to extract the JSON-RPC response.
function parseRpcResponse(text: string): RpcResponse {
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) {
    return JSON.parse(trimmed) as RpcResponse;
  }

  const events = trimmed.split("\n\n");
  for (const event of events) {
    const dataLine = event
      .split("\n")
      .find((line) => line.startsWith("data: "));
    if (dataLine) {
      return JSON.parse(dataLine.slice("data: ".length)) as RpcResponse;
    }
  }
  throw new Error(`No JSON-RPC response found in body: ${text}`);
}

async function send(
  request: Request
): Promise<{ status: number; body: RpcResponse }> {
  const response = await worker.fetch(request, env, ctx);
  const text = await response.text();
  return { status: response.status, body: parseRpcResponse(text) };
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
  id = 1
): Promise<RpcResult> {
  const { status, body } = await send(toolCallRequest(name, args, id));
  if (status !== 200 || body.error !== undefined || body.result === undefined) {
    throw new Error(
      `tools/call ${name} failed (status ${status}): ${JSON.stringify(body)}`
    );
  }
  return body.result;
}

function textOf(result: RpcResult): string {
  return (result.content ?? []).map((block) => block.text ?? "").join("\n");
}

function noteFromResult(result: RpcResult): NoteShape {
  const note = result.structuredContent?.note;
  if (typeof note !== "object" || note === null) {
    throw new Error(`Expected structured note, got: ${JSON.stringify(result)}`);
  }
  return note as NoteShape;
}

function summariesFromResult(result: RpcResult): NoteSummaryShape[] {
  const notes = result.structuredContent?.notes;
  if (!Array.isArray(notes)) {
    throw new Error(
      `Expected structured note summaries, got: ${JSON.stringify(result)}`
    );
  }
  return notes as NoteSummaryShape[];
}

async function clearNotes(): Promise<void> {
  let cursor: string | undefined;
  do {
    const page = await env.NOTES.list({
      prefix: "note:",
      ...(cursor === undefined ? {} : { cursor }),
    });
    await Promise.all(page.keys.map((key) => env.NOTES.delete(key.name)));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor !== undefined);
}

// ---------------------------------------------------------------------------
// SSE / subscriptions/listen helpers for notification testing
// ---------------------------------------------------------------------------

/** Reads a single chunk from an SSE reader with a timeout. Returns null on timeout or stream end. */
async function readSSEChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number
): Promise<ReadableStreamReadResult<Uint8Array> | null> {
  const timeout = new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error("sse timeout")), timeoutMs)
  );
  try {
    return await Promise.race([reader.read(), timeout]);
  } catch {
    return null;
  }
}

/** Opens a subscriptions/listen SSE stream and returns the reader plus a release function. */
async function openSSEListenStream(): Promise<{
  reader: ReadableStreamDefaultReader<Uint8Array>;
  release: () => void;
}> {
  const request = new Request("http://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      "Mcp-Protocol-Version": "2026-07-28",
      "Mcp-Method": "subscriptions/listen",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "subscriptions/listen",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
        notifications: {
          resourcesListChanged: true,
        },
      },
    }),
  });
  const response = await worker.fetch(request, env, ctx);
  if (!response.body) {
    throw new Error("SSE listen stream has no body");
  }
  const reader = response.body.getReader();
  let released = false;
  const release = () => {
    if (!released) {
      released = true;
      reader.releaseLock();
      response.body?.cancel();
    }
  };
  return { reader, release };
}

/** Collects raw SSE event blocks from a reader until at least one event is found or the timeout expires. */
async function collectSSEEvents(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number
): Promise<string[]> {
  const events: string[] = [];
  const decoder = new TextDecoder();
  let buffer = "";
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const chunk = await readSSEChunk(reader, deadline - Date.now());
    if (chunk === null) break;
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    const parts = buffer.split("\n\n");
    buffer = parts.pop() ?? "";
    for (const part of parts) {
      if (part.trim()) events.push(part);
    }
    if (events.length > 0) break;
  }
  return events;
}

/** Extracts the JSON-RPC notification method from an SSE event block, if present. */
function sseEventMethod(eventBlock: string): string | undefined {
  const dataLine = eventBlock
    .split("\n")
    .find((line) => line.startsWith("data: "));
  if (!dataLine) return undefined;
  try {
    const parsed = JSON.parse(dataLine.slice("data: ".length));
    return parsed.method;
  } catch {
    return undefined;
  }
}

beforeEach(async () => {
  await clearNotes();
});

describe("notes toolset", () => {
  it("registers four described tools with schemas and annotations", async () => {
    const { status, body } = await send(rpcRequest("tools/list", {}, 1));
    expect(status).toBe(200);
    expect(body.error).toBeUndefined();

    const tools = body.result?.tools ?? [];
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "create_note",
      "delete_note",
      "get_note",
      "list_notes",
    ]);

    for (const tool of tools) {
      expect(tool.title).toBeTruthy();
      expect(tool.description).toBeTruthy();
      expect(tool.inputSchema).toBeDefined();
      expect(tool.outputSchema).toBeDefined();
    }

    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    expect(byName.get("list_notes")?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
    });
    expect(byName.get("get_note")?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
    });
    expect(byName.get("create_note")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
    });
    expect(byName.get("delete_note")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
    });
  });

  it("creates, lists, gets, and deletes a note stored in KV", async () => {
    const created = await callTool("create_note", {
      title: "  Call Ali  ",
      content: "  Wants a price list on Friday.  ",
    });
    expect(created.isError).not.toBe(true);
    const note = noteFromResult(created);
    expect(note.title).toBe("Call Ali");
    expect(note.content).toBe("Wants a price list on Friday.");
    expect(note.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    );
    expect(Number.isNaN(Date.parse(note.createdAt))).toBe(false);
    expect(textOf(created)).toContain(note.id);

    const fetched = await callTool("get_note", { noteId: note.id });
    expect(fetched.isError).not.toBe(true);
    expect(noteFromResult(fetched)).toEqual(note);

    const listed = await callTool("list_notes", {});
    expect(listed.isError).not.toBe(true);
    const summaries = summariesFromResult(listed);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toEqual({
      id: note.id,
      title: note.title,
      createdAt: note.createdAt,
    });
    expect(summaries[0]).not.toHaveProperty("content");

    const deleted = await callTool("delete_note", { noteId: note.id });
    expect(deleted.isError).not.toBe(true);
    expect(deleted.structuredContent).toEqual({
      deleted: true,
      id: note.id,
      title: note.title,
    });
    expect(textOf(deleted)).toContain(note.id);

    const afterDelete = await callTool("get_note", { noteId: note.id });
    expect(afterDelete.isError).toBe(true);
    expect(textOf(afterDelete)).toContain(note.id);
    expect(textOf(afterDelete)).toContain("list_notes");
  });

  it("paginates list_notes with an opaque cursor and no full text", async () => {
    const createdNotes: NoteShape[] = [];
    for (let i = 0; i < 3; i += 1) {
      const created = await callTool(
        "create_note",
        { title: `Note ${i}`, content: `Full text ${i}` },
        i + 1
      );
      createdNotes.push(noteFromResult(created));
    }

    const first = await callTool("list_notes", { limit: 2 }, 10);
    const firstSummaries = summariesFromResult(first);
    const nextCursor = first.structuredContent?.nextCursor;
    expect(firstSummaries).toHaveLength(2);
    expect(typeof nextCursor).toBe("string");

    const second = await callTool(
      "list_notes",
      { limit: 2, cursor: nextCursor as string },
      11
    );
    const secondSummaries = summariesFromResult(second);
    expect(secondSummaries).toHaveLength(1);
    expect(second.structuredContent?.nextCursor).toBeNull();

    const allSummaries = [...firstSummaries, ...secondSummaries];
    expect(allSummaries.map((note) => note.id).sort()).toEqual(
      createdNotes.map((note) => note.id).sort()
    );
    for (const summary of allSummaries) {
      expect(summary).not.toHaveProperty("content");
    }
  });

  it("returns recoverable errors for missing notes", async () => {
    const missingId = "00000000-0000-4000-8000-000000000000";

    const missing = await callTool("get_note", { noteId: missingId });
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toContain(missingId);
    expect(textOf(missing)).toContain("list_notes");

    const missingDelete = await callTool("delete_note", {
      noteId: missingId,
    });
    expect(missingDelete.isError).toBe(true);
    expect(textOf(missingDelete)).toContain(missingId);
    expect(textOf(missingDelete)).toContain("list_notes");
  });

  it("returns clear validation errors before writing invalid notes to KV", async () => {
    const invalid = await callTool("create_note", { title: "Only a title" });
    expect(invalid.isError).toBe(true);
    expect(textOf(invalid)).toContain("Input validation error");
    expect(textOf(invalid)).toContain("content");

    const listed = await callTool("list_notes", {});
    expect(summariesFromResult(listed)).toHaveLength(0);
  });

  it("keeps 20 concurrent create_note calls separate and stateless", async () => {
    const created = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        callTool(
          "create_note",
          { title: `Concurrent note ${i}`, content: `Unique body ${i}` },
          i + 1
        )
      )
    );
    const notes = created.map(noteFromResult);
    expect(new Set(notes.map((note) => note.id)).size).toBe(20);

    const fetched = await Promise.all(
      notes.map((note, i) =>
        callTool("get_note", { noteId: note.id }, 100 + i)
      )
    );
    fetched.forEach((result, i) => {
      expect(result.isError).not.toBe(true);
      const note = noteFromResult(result);
      expect(note.id).toBe(notes[i].id);
      expect(note.title).toBe(`Concurrent note ${i}`);
      expect(note.content).toBe(`Unique body ${i}`);
    });
  });
});

// ---------------------------------------------------------------------------
// Resources and prompts
// ---------------------------------------------------------------------------

describe("resources and prompts", () => {
  it("lists the note://{id} resource template", async () => {
    const { status, body } = await send(rpcRequest("resources/templates/list", {}, 100));
    expect(status).toBe(200);
    expect(body.error).toBeUndefined();

    const templates = body.result?.resourceTemplates ?? [];
    expect(Array.isArray(templates)).toBe(true);
    expect(
      templates.some((t: unknown) => (t as { uriTemplate?: string }).uriTemplate === "note://{id}")
    ).toBe(true);
  });

  it("reads a note through the note://{id} resource", async () => {
    const created = await callTool("create_note", {
      title: "Resource Note",
      content: "Resource content text",
    });
    const note = noteFromResult(created);

    const { status, body } = await send(
      rpcRequest("resources/read", { uri: `note://${note.id}` }, 101)
    );
    expect(status).toBe(200);
    expect(body.error).toBeUndefined();

    const contents = body.result?.contents;
    expect(Array.isArray(contents)).toBe(true);
    expect(contents).toHaveLength(1);
    expect((contents as { text?: string }[])[0]?.text).toBe(note.content);
  });

  it("returns an error for an invalid UUID in a resource URI", async () => {
    const { status, body } = await send(
      rpcRequest("resources/read", { uri: "note://not-a-uuid" }, 102)
    );
    expect(status).toBe(200);
    expect(body.error).toBeDefined();
    expect(body.error?.message).toContain("Invalid note ID");
  });

  it("returns an error for a missing note in a resource URI", async () => {
    const missingId = "00000000-0000-4000-8000-000000000000";
    const { status, body } = await send(
      rpcRequest("resources/read", { uri: `note://${missingId}` }, 103)
    );
    expect(status).toBe(200);
    expect(body.error).toBeDefined();
    expect(body.error?.message).toContain(missingId);
  });

  it("lists the summarize_notes prompt", async () => {
    const { status, body } = await send(rpcRequest("prompts/list", {}, 104));
    expect(status).toBe(200);
    expect(body.error).toBeUndefined();

    const prompts = body.result?.prompts ?? [];
    expect(Array.isArray(prompts)).toBe(true);
    expect(
      prompts.some((p: unknown) => (p as { name?: string }).name === "summarize_notes")
    ).toBe(true);
  });

  it("gets the summarize_notes prompt without a tag argument", async () => {
    const { status, body } = await send(
      rpcRequest("prompts/get", { name: "summarize_notes", arguments: {} }, 105)
    );
    expect(status).toBe(200);
    expect(body.error).toBeUndefined();

    const messages = body.result?.messages;
    expect(Array.isArray(messages)).toBe(true);
    expect(messages).toHaveLength(1);
    expect((messages as { role?: string }[])[0]?.role).toBe("user");
    const text = (messages as { content?: { text?: string } }[])[0]?.content?.text;
    expect(typeof text).toBe("string");
    expect(text).toContain("list_notes");
    expect(text).toContain("get_note");
  });

  it("gets the summarize_notes prompt with a tag argument", async () => {
    const { status, body } = await send(
      rpcRequest("prompts/get", { name: "summarize_notes", arguments: { tag: "pricing" } }, 106)
    );
    expect(status).toBe(200);
    expect(body.error).toBeUndefined();

    const messages = body.result?.messages;
    expect(Array.isArray(messages)).toBe(true);
    expect(messages).toHaveLength(1);
    const text = (messages as { content?: { text?: string } }[])[0]?.content?.text;
    expect(typeof text).toBe("string");
    expect(text).toContain('pricing');
  });
});

// ---------------------------------------------------------------------------
// Resource list-changed notifications
// ---------------------------------------------------------------------------

describe("resource list-changed notifications", () => {
  it("sends resources/list_changed after a successful create_note", async () => {
    // Initialize the MCP session so the notification infrastructure is active.
    await send(rpcRequest("initialize", {
      protocolVersion: "2026-07-28",
      capabilities: {},
      clientInfo: { name: "test", version: "1.0.0" },
    }, 300));

    const { reader, release } = await openSSEListenStream();
    try {
      // Confirm the SSE stream is open by reading the acknowledged event.
      await collectSSEEvents(reader, 1000);

      // Create a note while the listen stream is open. The tool call succeeds,
      // which means execution reaches handler.notify.resourcesChanged() inside
      // the create_note try block — the notification is published to the shared
      // event bus for every open subscriptions/listen stream.
      const created = await callTool("create_note", {
        title: "Notify Create",
        content: "Notification test content",
      });
      expect(created.isError).not.toBe(true);

      // The notification must actually arrive on the open SSE stream.
      const postEvents = await collectSSEEvents(reader, 1500);
      const postMethods = postEvents.map(sseEventMethod);
      expect(postMethods).toContain("notifications/resources/list_changed");
    } finally {
      release();
    }
  });

  it("sends resources/list_changed after a successful delete_note", async () => {
    const created = await callTool("create_note", {
      title: "Notify Delete",
      content: "Will be deleted",
    });
    const note = noteFromResult(created);

    // Initialize the MCP session so the notification infrastructure is active.
    await send(rpcRequest("initialize", {
      protocolVersion: "2026-07-28",
      capabilities: {},
      clientInfo: { name: "test", version: "1.0.0" },
    }, 301));

    const { reader, release } = await openSSEListenStream();
    try {
      // Confirm the SSE stream is open by reading the acknowledged event.
      await collectSSEEvents(reader, 1000);

      // Delete the note while the listen stream is open. The tool call
      // succeeds, which means execution reaches
      // handler.notify.resourcesChanged() inside the delete_note try block.
      const deleted = await callTool("delete_note", { noteId: note.id });
      expect(deleted.isError).not.toBe(true);

      // The notification must actually arrive on the open SSE stream.
      const postEvents = await collectSSEEvents(reader, 1500);
      const postMethods = postEvents.map(sseEventMethod);
      expect(postMethods).toContain("notifications/resources/list_changed");
    } finally {
      release();
    }
  });

  it("does not send resources/list_changed after a failed create_note", async () => {
    await send(rpcRequest("initialize", {
      protocolVersion: "2026-07-28",
      capabilities: {},
      clientInfo: { name: "test", version: "1.0.0" },
    }, 302));

    const { reader, release } = await openSSEListenStream();
    try {
      // Confirm the SSE stream is open by reading the acknowledged event.
      await collectSSEEvents(reader, 1000);

      // Attempt to create a note without the required content field — validation
      // should fail before reaching handler.notify.resourcesChanged().
      const result = await send(
        toolCallRequest("create_note", { title: "No content" }, 200)
      );
      expect(result.body.error).toBeUndefined();
      expect((result.body.result as { isError?: boolean }).isError).toBe(true);

      // Wait briefly and confirm no notification event arrives.
      const events = await collectSSEEvents(reader, 1500);
      const methods = events.map(sseEventMethod);
      expect(methods).not.toContain("notifications/resources/list_changed");
    } finally {
      release();
    }
  });

  it("does not send resources/list_changed after a failed delete_note", async () => {
    const missingId = "00000000-0000-4000-8000-000000000000";

    await send(rpcRequest("initialize", {
      protocolVersion: "2026-07-28",
      capabilities: {},
      clientInfo: { name: "test", version: "1.0.0" },
    }, 303));

    const { reader, release } = await openSSEListenStream();
    try {
      // Confirm the SSE stream is open by reading the acknowledged event.
      await collectSSEEvents(reader, 1000);

      // Attempt to delete a non-existent note — should fail before reaching
      // handler.notify.resourcesChanged().
      const result = await send(
        toolCallRequest("delete_note", { noteId: missingId }, 201)
      );
      expect(result.body.error).toBeUndefined();
      expect((result.body.result as { isError?: boolean }).isError).toBe(true);

      // Wait briefly and confirm no notification event arrives.
      const events = await collectSSEEvents(reader, 1500);
      const methods = events.map(sseEventMethod);
      expect(methods).not.toContain("notifications/resources/list_changed");
    } finally {
      release();
    }
  });
});
