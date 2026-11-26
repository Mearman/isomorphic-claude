import { describe, expect, it } from "vitest";
import {
  answerInput,
  answerPermission,
  INITIALIZE_REQUEST,
  NOTIFICATION_CALLBACK,
  NOTIFY_TOOL,
  PAGE_SERVER,
  readOutput,
  sendMessage,
  startHost,
  written,
} from "./sdk-host.ts";

/** The lines of an outbox, parsed. */
function parsed(outbox: readonly string[]): unknown[] {
  return outbox.map((text): unknown => JSON.parse(text));
}

/** A control request line of the CLI. */
function request(id: string, body: Record<string, unknown>): string {
  return `${JSON.stringify({ type: "control_request", request_id: id, request: body })}\n`;
}

describe("the page as an SDK host", () => {
  it("writes its initialize request, declaring its MCP server and notification hook, then the first message", () => {
    expect(parsed(startHost("hello").outbox)).toEqual([
      {
        type: "control_request",
        request_id: INITIALIZE_REQUEST,
        request: {
          subtype: "initialize",
          hooks: { Notification: [{ hookCallbackIds: [NOTIFICATION_CALLBACK] }] },
          sdkMcpServers: [PAGE_SERVER],
        },
      },
      {
        type: "user",
        message: { role: "user", content: "hello" },
        parent_tool_use_id: null,
        session_id: "",
      },
    ]);
  });

  it("holds a permission request for the person and answers it as they choose, once", () => {
    const host = readOutput(
      written(startHost("x"), 2),
      request("r1", { subtype: "can_use_tool", tool_name: "Write", input: { file_path: "/a" } }),
    );
    expect(host.pending).toEqual([
      { requestId: "r1", toolName: "Write", input: { file_path: "/a" } },
    ]);
    expect(host.outbox).toEqual([]);
    const allowed = answerPermission(host, "r1", "allow");
    expect(parsed(allowed.outbox)).toEqual([
      {
        type: "control_response",
        response: {
          subtype: "success",
          request_id: "r1",
          response: { behavior: "allow", updatedInput: { file_path: "/a" } },
        },
      },
    ]);
    expect(allowed.pending).toEqual([]);
    expect(answerPermission(allowed, "r1", "deny")).toBe(allowed);
    expect(parsed(answerPermission(host, "r1", "deny").outbox)).toMatchObject([
      { response: { request_id: "r1", response: { behavior: "deny" } } },
    ]);
  });

  it("drops a permission request the CLI cancels", () => {
    const asking = request("r2", { subtype: "can_use_tool", tool_name: "Bash", input: {} });
    const asked = readOutput(startHost(""), asking);
    const cancelled = readOutput(
      asked,
      `${asking}${JSON.stringify({ type: "control_cancel_request", request_id: "r2" })}\n`,
    );
    expect(asked.pending).toHaveLength(1);
    expect(cancelled.pending).toEqual([]);
  });

  it("serves its MCP server: initialize, the tool list, and a call that shows its text", () => {
    const mcp = (id: string, message: Record<string, unknown>): string =>
      request(id, { subtype: "mcp_message", server_name: PAGE_SERVER, message });
    const stdout = [
      mcp("m1", { jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      mcp("m2", { jsonrpc: "2.0", method: "notifications/initialized" }),
      mcp("m3", { jsonrpc: "2.0", id: 2, method: "tools/list" }),
      mcp("m4", {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: NOTIFY_TOOL, arguments: { text: "build finished" } },
      }),
    ].join("");
    const host = readOutput(written(startHost(""), 1), stdout);
    expect(parsed(host.outbox)).toMatchObject([
      {
        response: {
          request_id: "m1",
          response: { mcp_response: { id: 1, result: { capabilities: { tools: {} } } } },
        },
      },
      { response: { request_id: "m2", response: { mcp_response: { result: {} } } } },
      {
        response: {
          request_id: "m3",
          response: { mcp_response: { id: 2, result: { tools: [{ name: NOTIFY_TOOL }] } } },
        },
      },
      {
        response: {
          request_id: "m4",
          response: { mcp_response: { id: 3, result: { content: [{ type: "text" }] } } },
        },
      },
    ]);
    expect(host.shown).toEqual(["build finished"]);
  });

  it("shows a notification its hook callback receives, and refuses a request it does not serve", () => {
    const host = readOutput(
      written(startHost(""), 1),
      request("h1", {
        subtype: "hook_callback",
        callback_id: NOTIFICATION_CALLBACK,
        input: { hook_event_name: "Notification", message: "Claude needs your permission" },
      }) + request("e1", { subtype: "request_user_dialog" }),
    );
    expect(host.shown).toEqual(["Claude needs your permission"]);
    expect(parsed(host.outbox)).toMatchObject([
      { response: { subtype: "success", request_id: "h1", response: {} } },
      { response: { subtype: "error", request_id: "e1" } },
    ]);
  });

  it("reads each complete line once and leaves a partial line for later", () => {
    const line = request("r3", { subtype: "can_use_tool", tool_name: "Edit", input: {} });
    const half = readOutput(startHost(""), `{"type":"system"}\n${line.slice(0, 10)}`);
    expect(half.pending).toEqual([]);
    const whole = readOutput(half, `{"type":"system"}\n${line}`);
    expect(whole.pending).toHaveLength(1);
    expect(readOutput(whole, `{"type":"system"}\n${line}`)).toBe(whole);
  });

  it("holds an MCP server's request for input until the person declines or cancels it, and drops one the CLI cancels", () => {
    const asking = request("i1", {
      subtype: "elicitation",
      mcp_server_name: "probe",
      message: "Pick one",
    });
    const host = readOutput(written(startHost(""), 1), asking);
    expect(host.inputs).toEqual([{ requestId: "i1", server: "probe", message: "Pick one" }]);
    expect(host.outbox).toEqual([]);
    expect(parsed(answerInput(host, "i1", "decline").outbox)).toEqual([
      {
        type: "control_response",
        response: { subtype: "success", request_id: "i1", response: { action: "decline" } },
      },
    ]);
    const cancelled = readOutput(
      host,
      `${asking}${JSON.stringify({ type: "control_cancel_request", request_id: "i1" })}\n`,
    );
    expect(cancelled.inputs).toEqual([]);
  });

  it("queues each further message from the person", () => {
    expect(parsed(sendMessage(written(startHost(""), 1), "again").outbox)).toMatchObject([
      { type: "user", message: { content: "again" } },
    ]);
  });
});
