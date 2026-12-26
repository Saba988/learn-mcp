import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import { z } from "zod";

// ---------------------------------------------------------------------------
// Notes schemas: tool descriptions and schemas are written for the model.
// Keep names, types and limits precise so invalid calls fail before they
// reach Workers KV.
// ---------------------------------------------------------------------------

const noteIdSchema = z
  .uuid()
  .describe(
    "The note's unique ID (a UUID), as returned by list_notes or create_note."
  );

const noteMetadataSchema = z.object({
  title: z
    .string()
    .min(1)
    .max(120)
    .describe("Short note title, between 1 and 120 characters."),
  createdAt: z
    .string()
    .describe("ISO 8601 UTC timestamp when the note was created."),
});

const noteSummarySchema = z.object({
  id: z.uuid().describe("The note's unique ID, used with get_note or delete_note."),
  title: z.string().describe("Short title summarizing the note."),
  createdAt: z.string().describe("ISO 8601 UTC timestamp when the note was created."),
});

const noteSchema = noteSummarySchema.extend({
  content: z.string().describe("The full text of the note, without truncation."),
});

const listNotesInputSchema = z.object({
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(20)
    .describe("Maximum number of note summaries to return in this page (1-50). Defaults to 20."),
  cursor: z
    .string()
    .min(1)
    .max(2048)
    .optional()
    .describe("Opaque next-page cursor from a previous list_notes result. Omit it for the first page."),
});

const getNoteInputSchema = z.object({
  noteId: noteIdSchema,
});

const createNoteInputSchema = z.object({
  title: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .describe("Short, specific title for the note, between 1 and 120 characters."),
  content: z
    .string()
    .trim()
    .min(1)
    .max(4000)
    .describe("Full note text, between 1 and 4000 characters. Keep it concise and factual."),
});

const deleteNoteInputSchema = z.object({
  noteId: noteIdSchema,
});

const listNotesOutputSchema = z.object({
  notes: z
    .array(noteSummarySchema)
    .describe("Note summaries in this page. Full note text is available through get_note."),
  nextCursor: z
    .string()
    .nullable()
    .describe("Opaque cursor for the next page, or null when there are no more notes."),
});

const getNoteOutputSchema = z.object({
  note: noteSchema,
});

const createNoteOutputSchema = z.object({
  note: noteSchema,
});

const deleteNoteOutputSchema = z.object({
  deleted: z.literal(true).describe("True when the note was deleted."),
  id: z.uuid().describe("The deleted note's ID."),
  title: z.string().describe("The deleted note's title."),
});

type Note = z.infer<typeof noteSchema>;
type NoteSummary = z.infer<typeof noteSummarySchema>;
type NoteMetadata = z.infer<typeof noteMetadataSchema>;
type ListNotesInput = z.infer<typeof listNotesInputSchema>;

// Schema for the optional `tag` argument of the summarize_notes prompt.
const summarizeNotesPromptArgsSchema = z.object({
  tag: z
    .string()
    .min(1)
    .max(120)
    .optional()
    .describe("Optional tag to filter notes before summarizing."),
});

// ---------------------------------------------------------------------------
// Tool result helpers
// ---------------------------------------------------------------------------

type ToolErrorResult = {
  content: Array<{ type: "text"; text: string }>;
  isError: true;
};

// A tool error is a normal MCP result with isError: true, not an exception.
// The model can read the message and take a different action.
function toolError(text: string): ToolErrorResult {
  return {
    content: [{ type: "text", text }],
    isError: true,
  };
}

// ---------------------------------------------------------------------------
// Workers KV helpers
// ---------------------------------------------------------------------------

// All notes live under one key prefix. The note ID is a UUID, so it is safe
// to use as the key suffix and as an opaque handle between tool calls.
const NOTE_PREFIX = "note:";

function noteKey(noteId: string): string {
  return `${NOTE_PREFIX}${noteId}`;
}

function parseStoredNote(raw: string): Note | null {
  try {
    const value: unknown = JSON.parse(raw);
    const parsed = noteSchema.safeParse(value);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

// KV list returns key metadata without fetching every note value. That lets
// list_notes stay small: it returns summaries while get_note fetches the full
// text for one note.
function summaryFromKey(key: {
  name: string;
  metadata?: unknown;
}): NoteSummary | null {
  const id = noteIdSchema.safeParse(key.name.slice(NOTE_PREFIX.length));
  const metadata = noteMetadataSchema.safeParse(key.metadata);
  if (!id.success || !metadata.success) return null;

  return {
    id: id.data,
    title: metadata.data.title,
    createdAt: metadata.data.createdAt,
  };
}

async function listStoredNotes(
  notes: KVNamespace,
  input: ListNotesInput
): Promise<{ notes: NoteSummary[]; nextCursor: string | null }> {
  const page = await notes.list({
    prefix: NOTE_PREFIX,
    limit: input.limit,
    ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
  });

  const summaries = page.keys.flatMap((key) => {
    const summary = summaryFromKey(key);
    return summary === null ? [] : [summary];
  });

  return {
    notes: summaries,
    nextCursor: page.list_complete ? null : page.cursor,
  };
}

// ---------------------------------------------------------------------------
// Handler (created once at module level)
// ---------------------------------------------------------------------------
//
// Cloudflare's stateless createMcpHandler serves MCP over Streamable HTTP
// at /mcp. We build it ONCE when the Worker starts. The factory runs for every
// request, builds a fresh McpServer with tools bound to that request's
// environment, and discards it after the reply. Notes themselves are stored
// in Workers KV, never in a Worker's memory, so any copy of the Worker can
// answer the next call.

const handler = createMcpHandler(
  () => {
    // env is imported from cloudflare:workers. The Workers runtime resolves
    // it for the current request, including the NOTES KV binding.
    const notes = env.NOTES;

    const server = new McpServer({
      name: "stockroom-step-03",
      version: "1.0.0",
    });

    // Tool 1: list_notes — paginated summaries, never the full note text.
    server.registerTool(
      "list_notes",
      {
        title: "List notes",
        description:
          "List account notes as short summaries (note ID, title, and creation time), one page at a time. Does not return note text. Use this to browse notes or find the ID needed for get_note or delete_note; use get_note to read a note's full text.",
        inputSchema: listNotesInputSchema,
        outputSchema: listNotesOutputSchema,
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ limit, cursor }) => {
        try {
          const output = await listStoredNotes(notes, { limit, cursor });
          const count = output.notes.length;
          const lines = output.notes.map(
            (note) => `- ${note.id}: "${note.title}" (created ${note.createdAt})`
          );
          const summary =
            count === 0
              ? "No notes found."
              : `Found ${count} note${count === 1 ? "" : "s"}:\n${lines.join("\n")}`;
          const more =
            output.nextCursor === null
              ? ""
              : `\nMore notes are available. nextCursor: ${output.nextCursor}`;

          return {
            content: [{ type: "text", text: `${summary}${more}` }],
            structuredContent: output,
          };
        } catch (error) {
          console.error("list_notes failed", error);
          return toolError(
            "Could not list notes. The cursor may be invalid; try again without a cursor, or retry if the notes store was temporarily unavailable."
          );
        }
      }
    );

    // Tool 2: get_note — fetch one note's complete text by ID.
    server.registerTool(
      "get_note",
      {
        title: "Get note",
        description:
          "Get one account note by its ID, including its title, full text, and creation time. Use this when you already have a note ID from list_notes or create_note; use list_notes to find an ID when you do not have one. Does not modify the note.",
        inputSchema: getNoteInputSchema,
        outputSchema: getNoteOutputSchema,
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ noteId }) => {
        try {
          const raw = await notes.get(noteKey(noteId));
          if (raw === null) {
            return toolError(
              `No note found with ID ${noteId}. Use list_notes to find valid note IDs.`
            );
          }

          const note = parseStoredNote(raw);
          if (note === null) {
            return toolError(
              `Note ${noteId} could not be read because its stored data is invalid.`
            );
          }

          return {
            content: [
              {
                type: "text",
                text: `Note "${note.title}" (${note.id})\nCreated: ${note.createdAt}\n\n${note.content}`,
              },
            ],
            structuredContent: { note },
          };
        } catch (error) {
          console.error("get_note failed", error);
          return toolError(
            "Could not read the note because the notes store was unavailable. Try again."
          );
        }
      }
    );

    // Tool 3: create_note — validate input, then save a new note in KV.
    server.registerTool(
      "create_note",
      {
        title: "Create note",
        description:
          "Create and save a new account note from a short title and its full text, returning the new note including the ID needed to read or delete it later. Use this when the user wants to record new information; use list_notes or get_note to read existing notes.",
        inputSchema: createNoteInputSchema,
        outputSchema: createNoteOutputSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      async ({ title, content }) => {
        try {
          const note: Note = {
            id: crypto.randomUUID(),
            title,
            content,
            createdAt: new Date().toISOString(),
          };
          const metadata: NoteMetadata = {
            title: note.title,
            createdAt: note.createdAt,
          };

          await notes.put(noteKey(note.id), JSON.stringify(note), { metadata });

          // Notify subscribed clients that the resource list has changed.
          handler.notify.resourcesChanged();

          return {
            content: [
              {
                type: "text",
                text: `Created note "${note.title}" with ID ${note.id}.`,
              },
            ],
            structuredContent: { note },
          };
        } catch (error) {
          console.error("create_note failed", error);
          return toolError(
            "Could not create the note because the notes store was unavailable. Try again."
          );
        }
      }
    );

    // Tool 4: delete_note — remove one note and confirm what was deleted.
    server.registerTool(
      "delete_note",
      {
        title: "Delete note",
        description:
          "Permanently delete one account note by its ID and return the deleted note's ID and title. This action cannot be undone. Use list_notes to find a note's ID and get_note to read a note's full text.",
        inputSchema: deleteNoteInputSchema,
        outputSchema: deleteNoteOutputSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      async ({ noteId }) => {
        try {
          const key = noteKey(noteId);
          const raw = await notes.get(key);
          if (raw === null) {
            return toolError(
              `No note found with ID ${noteId}. Use list_notes to find valid note IDs.`
            );
          }

          const note = parseStoredNote(raw);
          const title = note?.title ?? "Untitled note";
          await notes.delete(key);

          // Notify subscribed clients that the resource list has changed.
          handler.notify.resourcesChanged();

          const output = { deleted: true as const, id: noteId, title };
          return {
            content: [
              {
                type: "text",
                text: `Deleted note "${title}" (${noteId}).`,
              },
            ],
            structuredContent: output,
          };
        } catch (error) {
          console.error("delete_note failed", error);
          return toolError(
            "Could not delete the note because the notes store was unavailable. Try again."
          );
        }
      }
    );

    // Resource: note://{id} — read a single note by its ID.
    // A resource template covers resources too numerous to list individually;
    // clients read any note by its URI without the server listing every note.
    server.registerResource(
      "note",
      new ResourceTemplate("note://{id}", {
        list: undefined, // required by the SDK; templates cover unlisted resources
      }),
      {
        title: "Note",
        mimeType: "text/plain",
      },
      async (uri, { id }) => {
        const parsedId = noteIdSchema.safeParse(id);
        if (!parsedId.success) {
          throw new Error(`Invalid note ID: ${id}`);
        }

        const raw = await notes.get(noteKey(parsedId.data));
        if (raw === null) {
          throw new Error(
            `No note found with ID ${parsedId.data}. Use list_notes to find valid note IDs.`
          );
        }

        const note = parseStoredNote(raw);
        if (note === null) {
          throw new Error(
            `Note ${parsedId.data} could not be read because its stored data is invalid.`
          );
        }

        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "text/plain",
              text: note.content,
            },
          ],
        };
      }
    );

    // Prompt: summarize_notes — a ready-made message template the user picks.
    server.registerPrompt(
      "summarize_notes",
      {
        description:
          "Summarize the user's notes, optionally filtered by a tag.",
        argsSchema: summarizeNotesPromptArgsSchema,
      },
      async ({ tag }) => {
        const filterText = tag ? ` with the tag "${tag}"` : "";
        return {
          messages: [
            {
              role: "user" as const,
              content: {
                type: "text" as const,
                text: `Summarize the user's notes${filterText}. Use the list_notes tool to find note IDs, then use get_note to read each note's full text, and provide a concise summary of their content.`,
              },
            },
          ],
        };
      }
    );

    return server;
  },
  // corsOptions: false disables the Cloudflare wrapper's CORS/origin validation,
  // which is only meaningful for browser clients. Our MCP clients (Claude,
  // ChatGPT, the Inspector) are non-browser clients, and the test harness
  // sends requests without browser-style Origin headers.
  { corsOptions: false }
);

// ---------------------------------------------------------------------------
// Worker entry point
// ---------------------------------------------------------------------------
//
// Every request to the Worker goes through fetch. Requests to /mcp are
// handed to the MCP handler; everything else gets a 404.
export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Response | Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/mcp") {
      return handler(request, env, ctx);
    }
    return new Response("Not found", { status: 404 });
  },
};
