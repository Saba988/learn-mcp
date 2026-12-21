https://learn-mcp-step-02.saba-ai-lab.workers.dev/mcp

# Step 02: Designing Good Tools — Project Notes

## What I built

For Step 02, I turned the demo server from Step 01 into a small account-notes MCP server for Stockroom. The server is called `stockroom-step-02` and is deployed as the Cloudflare Worker `learn-mcp-step-02`, so Step 01 can stay online separately. It runs on Cloudflare Workers and serves MCP over Streamable HTTP at `/mcp`.

The server has four tools: `list_notes`, `get_note`, `create_note`, and `delete_note`. Notes are saved in Cloudflare Workers KV through the `NOTES` binding, in the `learn-mcp-step-02-notes` namespace. I tested all four tools in Claude and ChatGPT.

## Design decisions

- **Cloudflare Workers:** I used Cloudflare Workers because the bootcamp stack uses it for remote MCP servers. The Worker is separate from Step 01 (`learn-mcp-step-01`), has its own `wrangler.jsonc`, and uses compatibility date `2026-12-21`.
- **Workers KV instead of Worker memory:** Cloudflare can run many copies of a Worker, so a note kept only in one copy's memory might be missing when another copy answers the next call. Storing notes in KV lets any copy read them. KV is eventually consistent (a new write can take up to a minute to show in another region), which is acceptable for notes. Each note is stored under the key `note:<uuid>` with its title and creation time also kept as KV metadata.
- **Stateless MCP handler:** I used Cloudflare's stateless `createMcpHandler` from `agents/mcp/server` with `McpServer` from `@modelcontextprotocol/server` (MCP SDK v2). The handler is created once at module level, but it builds a fresh server for each request, and the notes live in KV rather than in the server's memory.
- **Clear tool names and descriptions:** Each tool name says what it does, and each description explains when to use it and when to use another tool instead. For example, `list_notes` returns short summaries and points to `get_note` for the full text, so the model does not load every full note when it only needs to find an ID.
- **Tight input schemas with Zod 4:** All inputs use `z.object(...)` schemas. `noteId` must be a UUID. `create_note` requires a trimmed `title` (1–120 characters) and trimmed `content` (1–4000 characters). `list_notes` accepts an optional `limit` from 1 to 50 (default 20) and an optional cursor for the next page.
- **Structured output plus readable text:** Each tool has an output schema and returns `structuredContent` for reliable use by code, plus a short text summary for the model and user. For example, `create_note` returns the new note with its ID and `createdAt` time.
- **Annotations for host safety:** `list_notes` and `get_note` are marked `readOnlyHint: true` and `destructiveHint: false`. `create_note` is `readOnlyHint: false`, `destructiveHint: false`, and `idempotentHint: false`. `delete_note` is `readOnlyHint: false`, `destructiveHint: true`, and `idempotentHint: false`, so hosts know it permanently removes a note. All four set `openWorldHint: false`.
- **Recoverable errors:** Errors are returned as normal MCP tool results with `isError: true` and a useful message instead of throwing an opaque failure. A missing note tells the model to use `list_notes` to find a valid ID. Validation errors fail before anything is written to KV, and KV failures return a clear message the model can retry or report.

### The four tools

| Tool | Input | What it does | Annotations |
| --- | --- | --- | --- |
| `list_notes` | optional `limit` (1–50, default 20), optional `cursor` | Returns one page of note summaries (`id`, `title`, `createdAt`) and a `nextCursor`, without the full note text | `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true` |
| `get_note` | `noteId` (UUID) | Returns one note's title, full content, ID and creation time | `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true` |
| `create_note` | `title` (1–120 chars), `content` (1–4000 chars) | Creates a note with a new UUID and ISO UTC timestamp, saves it in KV, and returns the new note | `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false` |
| `delete_note` | `noteId` (UUID) | Permanently deletes one note and returns its ID and title | `readOnlyHint: false`, `destructiveHint: true`, `idempotentHint: false` |

## How to run and test

Run these commands from inside `step-02-tool-design/`:

```bash
npm install
npm run dev        # starts the local Worker at http://localhost:8787/mcp
npm run typecheck  # runs wrangler types && tsc --noEmit
npm test           # runs vitest run
npm run deploy     # deploys the Worker with wrangler deploy
```

- **Local testing:** After `npm run dev`, connect MCP Inspector (or another MCP client) to `http://localhost:8787/mcp` and try the four tools.
- **Automated tests:** `npm test` runs six tests in the Cloudflare Workers runtime using `@cloudflare/vitest-plugin`, with the real `NOTES` binding loaded from `wrangler.jsonc`. The tests check that the four tools are registered with descriptions, schemas and annotations; that a note can be created, listed, read and deleted; that `list_notes` paginates without returning full text; that missing notes return recoverable errors; that invalid input fails validation without writing to KV; and that 20 concurrent `create_note` calls stay separate.
- **Testing in Claude and ChatGPT:** I connected the deployed server to Claude and ChatGPT and tested all four tools. The screenshots show creating a note, listing notes, reading a note by its ID, and deleting a note. The ChatGPT screenshots also show the list being empty after the note was deleted.
- **Secrets:** This step needs no secrets. `.dev.vars` is listed in `.gitignore` and is not committed; only the placeholder `.dev.vars.example` is kept.
- **Live requests:** The deployed endpoint is `https://learn-mcp-step-02.saba-ai-lab.workers.dev/mcp`, and a read-only `tools/list` request returned HTTP 200 with all four tools.


## Reflection

**What I learned:**  
In this step, I learned how to design MCP tools properly so that AI models can understand and use them correctly. I got a better understanding of tool names, descriptions, input validation, and error handling. I also learned why we use Cloudflare KV to store data instead of keeping it in memory, especially when working with stateless servers.

**What was difficult and how I overcame it:**  
The most confusing part for me was understanding how a stateless MCP server can still save and remember notes. At first, I wasn't fully clear about how the Worker, KV binding, and tools work together. I understood it better by going through the code step by step, checking the KV configuration, running the tests, and testing all four tools in both Claude and ChatGPT.

**What I want to learn independently next:**  
Next, I want to explore MCP resources and prompts. I have learned how to create and use MCP tools, and now I want to understand how resources and prompts work and how I can add them to my own MCP server.
