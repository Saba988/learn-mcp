import { describe, expect, it } from "vitest";
import worker from "../index";

// Shape of the JSON-RPC response body returned by the MCP handler for a
// tools/call request. Cast the parsed JSON to this so we can inspect fields
// without `any`.
type ToolCallResponse = {
  jsonrpc: string;
  id: number;
  result?: {
    content?: Array<{ type: string; text: string }>;
  };
};

// Minimal mock execution context for the Workers fetch handler. The handler
// only calls waitUntil / passThroughOnException in error paths, so a stub is
// enough for these read-only tool tests.
const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
  abort: () => {},
} as unknown as ExecutionContext;

const env = {};

function greetRequest(name: string, id: number): Request {
  return new Request("http://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: "greet",
        arguments: { name },
      },
    }),
  });
}

// The SDK's Streamable HTTP transport responds with text/event-stream (SSE),
// not plain JSON. Parse the SSE body to extract the JSON-RPC response data.
// SSE format: fields like `data: {...}` separated by newlines, events
// separated by blank lines.
function parseSseResponse(text: string): ToolCallResponse {
  const events = text.split("\n\n");
  for (const event of events) {
    const dataLine = event
      .split("\n")
      .find((line) => line.startsWith("data: "));
    if (dataLine) {
      return JSON.parse(dataLine.slice("data: ".length)) as ToolCallResponse;
    }
  }
  throw new Error(`No data event found in SSE response: ${text}`);
}

describe("statelessness", () => {
  it("answers 20 concurrent greet calls, each with its own name, never mixed up", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `user-${i + 1}`);

    // Fire all 20 calls at the same time. If the McpServer (or any request
    // state) lived at module level, concurrent calls could share state and a
    // name could end up in the wrong reply.
    const responses = await Promise.all(
      names.map((name, i) => worker.fetch(greetRequest(name, i + 1), env, ctx))
    );

    // Every response must be successful.
    for (const response of responses) {
      expect(response.status).toBe(200);
    }

    // Parse each SSE response body into a JSON-RPC response object.
    const bodies = await Promise.all(
      responses.map(async (r) => parseSseResponse(await r.text()))
    );

    bodies.forEach((body, i) => {
      // The response echoes back the same request id it was sent.
      expect(body.id).toBe(i + 1);
      // The greeting text must contain the name that was sent with this call,
      // never a different call's name.
      const text = body.result?.content?.[0]?.text ?? "";
      expect(text).toContain(names[i]);
    });
  });
});
