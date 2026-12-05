# Step 00: Readiness Check

## Tool versions

| Tool | Version |
| --- | --- |
| Node.js | v26.14.0 |
| npm | 11.21.3 |
| git | 2.52.0.windows.1 |
| Wrangler | 4.171.0 |

Date checked: 2026-12-05

## The seven checks

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | ✅ | Forked panaversity/learn-mcp to github.com/Saba988/learn-mcp, cloned locally at C:\Learn-MCP\learn-mcp, on main and clean. Commit/tag/push to be done in GitHub Desktop. |
| 2. The terminal | ✅ | node v26.14.0, npm 11.21.3, git 2.52.0.windows.1, wrangler 4.171.0 all printed (Node above 24.22.1). $env:STOCKROOM_ENV set only in one PowerShell session; new window is a new process and does not inherit it. |
| 3. Reading TypeScript | ✅ | checkStock({sku:"A-1",quantity:2.5}) returns ok:false because quantity 2.5 fails .int().positive(); await waits for the fetch promise; HTTP 404 returns ok:false since res.ok is false outside 200-299. |
| 4. HTTP, JSON and APIs | ✅ | HTTP/1.1 200 OK; content-type application/json; charset=utf-8; default_branch main; nonexistent repo returns 404 Not Found. Authorization: Bearer carries an auth token. |
| 5. SQL basics | ✅ | One row: Karachi Foods | 500. WHERE removes order 12 before grouping; orders.customer_id is a foreign key to customers.id. |
| 6. Keeping secrets safe | ✅ | .gitignore line .dev.vars keeps it out of git. Locally from .dev.vars; production from wrangler secret put NEON_URL. If a key is pushed, rotate first (new key, revoke old). |
| 7. Working with Claude in a Claude project | ✅ | OpenCode free route: no Claude project, no auto-loaded .claude/skills. Local folder C:\Learn-MCP\learn-mcp and fork github.com/Saba988/learn-mcp present. No commits/pushes made by the agent; all Git work is mine in GitHub Desktop. |

## Done by hand or skipped

- Step 00 was done with the free route (OpenCode and free models), not a paid Claude plan.

## Reflection

- What I learned: Step 00 helped me understand the seven core skills needed for upcoming steps. I also learned how to use OpenCode as a free alternative to Claude, verify AI-generated code through testing, and use NOTES.md as project memory.

- What was challenging: Understanding environment variables in PowerShell and why they don't carry over to a new terminal. I also learned that leaked API keys must be rotated and revoked, not just deleted from GitHub.

- What's next: Moving to Step 01, where I'll build my first remote MCP server using Cloudflare, explore TypeScript strict mode, Zod schemas, and Cloudflare Workers.
