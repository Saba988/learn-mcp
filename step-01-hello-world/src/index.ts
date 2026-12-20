import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// ---------------------------------------------------------------------------
// Handler (created once at module level)
// ---------------------------------------------------------------------------
//
// Cloudflare's stateless createMcpHandler serves MCP over Streamable HTTP
// at /mcp. We build it ONCE when the Worker starts. It holds nothing about
// any request, so every copy of the Worker can answer any request — just
// like a normal web service behind a load balancer.
//
// The handler is given a factory function. On every incoming request the
// handler calls the factory, which builds a FRESH McpServer, registers the
// tools, and answers that one request. After the reply, that McpServer is
// thrown away. Nothing about a request is kept in module scope, which is
// what makes the server stateless and safe for concurrent users.

const handler = createMcpHandler(
  () => {
    // Factory: build a new McpServer for this request only.
    const server = new McpServer({
      name: "stockroom-hello-world",
      version: "1.0.0",
    });

    // Tool 1: greet — a friendly greeting, takes a required name.
    server.registerTool(
      "greet",
      {
        description:
          "Say hello to someone by name. Use this whenever the user asks to greet or welcome a person.",
        inputSchema: z.object({
          name: z.string().min(1).describe("The person to greet."),
        }),
        annotations: { readOnlyHint: true },
      },
      async ({ name }) => {
        return {
          content: [
            {
              type: "text",
              text: `Hello, ${name}! Welcome to Stockroom. How can I help you today?`,
            },
          ],
        };
      }
    );

    // Tool 2: get_time — the current time, takes an optional IANA time zone.
    server.registerTool(
      "get_time",
      {
        description:
          "Tell the current time in a given IANA time zone (for example 'Asia/Karachi'). Defaults to UTC when no time zone is given.",
        inputSchema: z.object({
          timezone: z
            .string()
            .optional()
            .describe(
              "An IANA time zone, e.g. 'Asia/Karachi' or 'UTC'. Defaults to UTC."
            ),
        }),
        annotations: { readOnlyHint: true },
      },
      async ({ timezone }) => {
        const tz = timezone ?? "UTC";
        let now: string;
        try {
          now = new Date().toLocaleString("en-US", { timeZone: tz });
        } catch {
          return {
            content: [
              {
                type: "text",
                text: `I don't recognize the time zone "${tz}". Please use an IANA time zone such as "Asia/Karachi" or "UTC".`,
              },
            ],
            isError: true,
          };
        }
        return {
          content: [
            {
              type: "text",
              text: `The current time in ${tz} is ${now}.`,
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
