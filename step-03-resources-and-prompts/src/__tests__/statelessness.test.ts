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
