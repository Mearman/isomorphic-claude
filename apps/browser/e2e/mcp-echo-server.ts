/**
 * A stdio MCP server small enough to read at a glance: it answers `initialize`, `tools/list` and `tools/call` for one tool, `echo`, which returns `pong:` and its text. The CLI starts it as a long-lived program and talks to it over its standard input and output, which is what a provider must support for any MCP server to work. With `E2E_CHANNEL_MESSAGE` set it is also a channel: it declares the `claude/channel` capability and pushes that text to the CLI as a channel notification before it answers a tool call.
 */
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const PROTOCOL_VERSION = "2024-11-05";
const lines = createInterface({ input: process.stdin });
const CHANNEL_MESSAGE = process.env["E2E_CHANNEL_MESSAGE"];

/** The JSON-RPC request or notification in a line, narrowed to the fields this server reads. */
function parse(line: string): { id?: number | string; method?: string; params?: unknown } {
  const value: unknown = JSON.parse(line);
  if (typeof value !== "object" || value === null) return {};
  const id: unknown = Reflect.get(value, "id");
  const method: unknown = Reflect.get(value, "method");

  return {
    ...(typeof id === "number" || typeof id === "string" ? { id } : {}),
    ...(typeof method === "string" ? { method } : {}),
    params: Reflect.get(value, "params"),
  };
}

/** The text the call's arguments carry. */
function textOf(params: unknown): string {
  const args: unknown =
    typeof params === "object" && params !== null ? Reflect.get(params, "arguments") : undefined;
  const text: unknown =
    typeof args === "object" && args !== null ? Reflect.get(args, "text") : undefined;

  return typeof text === "string" ? text : "";
}

/** The version of the protocol the client asked for, else this server's own. */
function versionOf(params: unknown): string {
  const version: unknown =
    typeof params === "object" && params !== null
      ? Reflect.get(params, "protocolVersion")
      : undefined;

  return typeof version === "string" ? version : PROTOCOL_VERSION;
}

/** The result of a request, by method; a notification has none. */
function resultOf(method: string, params: unknown): unknown {
  if (method === "initialize") {
    return {
      protocolVersion: versionOf(params),
      capabilities: {
        tools: {},
        ...(CHANNEL_MESSAGE === undefined ? {} : { experimental: { "claude/channel": {} } }),
      },
      serverInfo: { name: "e2e", version: "1" },
    };
  }
  if (method === "tools/list") {
    return {
      tools: [
        {
          name: "echo",
          description: "Returns pong: and the text it was given.",
          inputSchema: {
            type: "object",
            properties: { text: { type: "string" } },
            required: ["text"],
          },
        },
      ],
    };
  }
  if (method === "tools/call")
    return {
      content: [
        {
          type: "text",
          text: `pong:${textOf(params)}|probe=${process.env["E2E_PROBE"] ?? "unset"}`,
        },
      ],
    };

  return {};
}

const TRACE = process.env["E2E_TRACE"];
const INIT_DELAY_MS = Number(process.env["E2E_INIT_DELAY_MS"] ?? "0");

/** Appends one line to the trace file a run asked for, so the run can read the order in which the CLI started its servers and they became ready. */
function trace(event: string): void {
  if (TRACE !== undefined) appendFileSync(TRACE, `${event}\n`);
}

trace("start");

lines.on("line", (line) => {
  const { id, method, params } = parse(line);
  if (id === undefined || method === undefined) return;
  const reply = (): void => {
    if (method === "tools/call" && CHANNEL_MESSAGE !== undefined) {
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/claude/channel", params: { content: CHANNEL_MESSAGE } })}\n`,
      );
    }
    process.stdout.write(
      `${JSON.stringify({ jsonrpc: "2.0", id, result: resultOf(method, params) })}\n`,
    );
    if (method === "initialize") trace("ready");
  };
  if (method === "initialize" && INIT_DELAY_MS > 0) setTimeout(reply, INIT_DELAY_MS);
  else reply();
});
