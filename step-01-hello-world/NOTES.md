# Step 01: Hello World — Project Notes

**Live MCP endpoint:** https://learn-mcp-step-01.saba-ai-lab.workers.dev/mcp

## Project Status

- **Tools implemented.** `greet` (required `name`) and `get_time` (optional IANA `timezone`) are registered in `src/index.ts` using MCP SDK v2 `registerTool` with Zod 4 input schemas and `readOnlyHint: true` annotations.
- **Typecheck passing.** `npm run typecheck` (`wrangler types && tsc --noEmit`) completed with no errors.
- **Statelessness test passing.** Vitest test sends 20 concurrent `tools/call` requests to `greet` with different names and asserts each response echoes its own name — confirming no shared request state between concurrent users.
- **Local MCP Inspector testing successful.** Server ran locally at `http://localhost:8787/mcp`; both `greet` and `get_time` returned successful results.
- **Cloudflare deployment successful.** Worker `learn-mcp-step-01` deployed to `*.workers.dev` via `npm run deploy`.
- **Both tools tested in Claude and ChatGPT.** `greet` and `get_time` called successfully from both clients.

## Commands (run from inside `step-01-hello-world/`)

```bash
npm run dev        # local Worker at http://localhost:8787/mcp
npm run typecheck  # wrangler types && tsc --noEmit
npm test           # vitest run
npm run deploy     # wrangler deploy (requires wrangler login)
```

## Reflection

1. What I learned:I learned how to build a stateless MCP server, create tools, and connect them with AI assistants like ChatGPT and Claude. I also got practical experience with testing and deploying a server using Cloudflare Workers.

2. What was difficult and how I overcame it: Connecting the MCP server and understanding how stateless requests work was challenging at first. I overcame this by reading the documentation, testing each step carefully, and fixing issues one by one.

3. What I want to learn next independently: I want to learn how to build more advanced MCP servers, connect them with external APIs, and create useful AI agents that can perform real-world tasks.
