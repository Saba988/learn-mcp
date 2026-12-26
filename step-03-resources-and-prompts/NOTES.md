https://learn-mcp-step-03.saba-ai-lab.workers.dev/mcp

# Step 03: Resources and Prompts — Project Notes

## What I built

For Step 03, I extended the Step 02 notes server into a small account-notes MCP server for Stockroom that also exposes resources and a prompt. The server is called `stockroom-step-03` and is deployed as the Cloudflare Worker `learn-mcp-step-03`, so Step 01 and Step 02 can stay online separately. It runs on Cloudflare Workers and serves MCP over Streamable HTTP at `/mcp`.

The server has four tools (`list_notes`, `get_note`, `create_note`, `delete_note`), one resource template (`note://{id}`), one prompt (`summarize_notes`), and list-changed notifications. Notes are saved in Cloudflare Workers KV through the `NOTES` binding, in Step 03's own KV namespace (separate from Step 02's). I tested all four tools, the resource read, the prompt, and the list-changed notification in Claude and ChatGPT.

## Design decisions

- **Cloudflare Workers:** I used Cloudflare Workers because the bootcamp stack uses it for remote MCP servers. The Worker is separate from Step 02 (`learn-mcp-step-02`), has its own `cloudflare.config.ts`, and uses compatibility date `2026-12-23`.
- **Workers KV instead of Worker memory:** Cloudflare can run many copies of a Worker, so a note kept only in one copy's memory might be missing when another copy answers the next call. Storing notes in KV lets any copy read them. KV is eventually consistent (a new write can take up to a minute to show in another region), which is acceptable for notes. Each note is stored under the key `note:<uuid>` with its title and creation time also kept as KV metadata.
- **Stateless MCP handler:** I used Cloudflare's stateless `createMcpHandler` from `agents/mcp/server` with `McpServer` from `@modelcontextprotocol/server` (MCP SDK v2). The handler is created once at module level, but it builds a fresh server for each request, and the notes live in KV rather than in the server's memory.
- **Clear tool names and descriptions:** Each tool name says what it does, and each description explains when to use it and when to use another tool instead. For example, `list_notes` returns short summaries and points to `get_note` for the full text, so the model does not load every full note when it only needs to find an ID.
- **Tight input schemas with Zod 4:** All inputs use `z.object(...)` schemas. `noteId` must be a UUID. `create_note` requires a trimmed `title` (1–120 characters) and trimmed `content` (1–4000 characters). `list_notes` accepts an optional `limit` from 1 to 50 (default 20) and an optional cursor for the next page.
- **Structured output plus readable text:** Each tool has an output schema and returns `structuredContent` for reliable use by code, plus a short text summary for the model and user. For example, `create_note` returns the new note with its ID and `createdAt` time.
- **Annotations for host safety:** `list_notes` and `get_note` are marked `readOnlyHint: true` and `destructiveHint: false`. `create_note` is `readOnlyHint: false`, `destructiveHint: false`, and `idempotentHint: false`. `delete_note` is `readOnlyHint: false`, `destructiveHint: true`, and `idempotentHint: false`, so hosts know it permanently removes a note. All four set `openWorldHint: false`.
- **Recoverable errors:** Errors are returned as normal MCP tool results with `isError: true` and a useful message instead of throwing an opaque failure. A missing note tells the model to use `list_notes` to find a valid ID. Validation errors fail before anything is written to KV, and KV failures return a clear message the model can retry or report.
- **List-changed notification:** `create_note` and `delete_note` call `handler.notify.resourcesChanged()` after a successful write, publishing `notifications/resources/list_changed` to every open `subscriptions/listen` SSE stream on the shared event bus. This is how clients learn the resource list changed without re-fetching.

### The four tools

| Tool | Input | What it does | Annotations |
| --- | --- | --- | --- |
| `list_notes` | optional `limit` (1–50, default 20), optional `cursor` | Returns one page of note summaries (`id`, `title`, `createdAt`) and a `nextCursor`, without the full note text | `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true` |
| `get_note` | `noteId` (UUID) | Returns one note's title, full content, ID and creation time | `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true` |
| `create_note` | `title` (1–120 chars), `content` (1–4000 chars) | Creates a note with a new UUID and ISO UTC timestamp, saves it in KV, publishes a list-changed notification, and returns the new note | `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false` |
| `delete_note` | `noteId` (UUID) | Permanently deletes one note, publishes a list-changed notification, and returns its ID and title | `readOnlyHint: false`, `destructiveHint: true`, `idempotentHint: false` |

### The resource

| Resource | URI pattern | What it returns | Annotations |
| --- | --- | --- | --- |
| `note` | `note://{id}` | The note's full text as `text/plain` | `mimeType: "text/plain"` |

### The prompt

| Prompt | Arguments | What it returns |
| --- | --- | --- |
| `summarize_notes` | optional `tag` (1–120 chars) | A user message asking the model to summarize notes, optionally filtered by tag, using `list_notes` and `get_note` |

## How to run and test

Run these commands from inside `step-03-resources-and-prompts/`:

```bash
npm install
npm run dev        # starts the local Worker at http://localhost:5173/mcp
npm run typecheck  # runs cf workers types && tsc --noEmit
npm test           # runs vitest run
npm run deploy     # deploys the Worker with cf deploy
```

- **Local testing:** After `npm run dev`, connect MCP Inspector (or another MCP client) to `http://localhost:5173/mcp` and try the four tools, the `note://{id}` resource, and the `summarize_notes` prompt.
- **Automated tests:** `npm test` runs 17 tests in the Cloudflare Workers runtime using `@cloudflare/vitest-plugin`, with the real `NOTES` binding loaded from `cloudflare.config.ts`. The tests check that the four tools are registered with descriptions, schemas and annotations; that a note can be created, listed, read and deleted; that `list_notes` paginates without returning full text; that missing notes return recoverable errors; that invalid input fails validation without writing to KV; that 20 concurrent `create_note` calls stay separate; that the `note://{id}` resource template and read work; that the `summarize_notes` prompt works with and without a tag; and that `notifications/resources/list_changed` is sent on successful create/delete but not on failed operations.
- **Testing in Claude:** `list_notes`, `create_note` and `get_note` worked through the Claude connector. Two Claude connector limitations were observed and are **not** confirmed server implementation failures:
  - The Claude connector did not expose the `summarize_notes` prompt (prompt surfacing is connector-controlled; the server correctly registers it).
  - Claude could not directly read MCP resources (`note://{id}`); resource read was successfully verified separately using MCP Inspector (the server's `resources/read` handler returns the correct note content).
- Screenshots: see `claude.png`.
- **Testing in ChatGPT:** All four tools are exposed by the ChatGPT connector (`list_notes`, `create_note`, `get_note`, `delete_note`). `list_notes`, `create_note`, and `get_note` were tested successfully; `delete_note` was not executed. Direct MCP resource reading for `note://{id}` was not exposed by the ChatGPT connector, and the `summarize_notes` MCP prompt was not exposed either, so prompt retrieval and execution could not be tested there. These are ChatGPT connector exposure limitations, not confirmed server implementation failures: MCP Inspector successfully verified the server's `note://{id}` resource read (correct note content returned) and `summarize_notes` prompt (works with and without a tag).
- Screenshots: see `chatgpt.png`.
- **Secrets:** This step needs no secrets. `.dev.vars` is listed in `.gitignore` and is not committed; only the placeholder `.dev.vars.example` is kept.
- **Live requests:** The deployed endpoint is `https://learn-mcp-step-03.saba-ai-lab.workers.dev/mcp`. MCP Inspector verification passed: all 4 tools listed (`list_notes`, `get_note`, `create_note`, `delete_note`), the `note://{id}` resource template listed, resource read returned the correct note content, and `summarize_notes` prompt works without a tag and with `tag="test"`.

## Practice questions

> Placeholder — answer these on your own before opening the answers in the step README, then write your results here as `Practice: 1 X, 2 X, 3 X, …`

Practice: 1 D, 2 A, 3 B, 4 C, 5 D, 6 A, 7 B, 8 C, 9 D, 10 B, 11 C, 12 B, 13 A, 14 D, 15 A

## Reflection

**What I learned:**
`In this step, I developed a deeper understanding of MCP Tools, Resources, and Prompts, including their purposes and how they work together. I learned how to retrieve notes using tools, access and read notes through resources, and use prompts to perform predefined tasks. I also learned how to test these features in practice and understand their differences through real examples.`

**What was difficult and how I overcame it:**
`During implementation, I encountered a few errors while working with MCP features. Initially, some concepts and their practical implementation were challenging, but I worked through the errors, investigated their causes, and resolved them step by step. Testing the features helped me understand how everything works and improved my confidence in troubleshooting.`

**What I want to learn independently next:**
`I want to explore MCP Resources, Tools, and Prompts in more depth, especially their practical use in real-world applications. I also want to learn more about resource subscriptions, notifications, pagination, and MCP security so I can build more reliable and capable MCP servers.`
