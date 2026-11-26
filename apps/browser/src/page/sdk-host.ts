import { z } from "zod";

/**
 * The page as an Agent SDK host: what it writes to a printed run's open standard input (`--input-format stream-json`) and how it answers the control requests the CLI writes to its standard output. The CLI and the host speak one JSON object per line in each direction; a control request carries a `request_id` that its control response repeats.
 */

/** The name of the in-process MCP server the page declares in its `initialize` request and serves itself. */
export const PAGE_SERVER = "page";

/** The one tool of the page's MCP server: it shows a line of text to the person in the page. */
export const NOTIFY_TOOL = "notify";

/** The id under which the page registers its Notification hook callback. */
export const NOTIFICATION_CALLBACK = "page-notification";

/** The `request_id` of the page's own `initialize` request. */
export const INITIALIZE_REQUEST = "page-initialize";

/** A permission request the CLI sent the page (`can_use_tool`), waiting for the person's answer. */
export interface PermissionRequest {
  readonly requestId: string;
  readonly toolName: string;
  readonly input: Readonly<Record<string, unknown>>;
}

/** An MCP server's request for input the CLI passed to the page (`elicitation`), waiting for the person to decline or cancel it. */
export interface InputRequest {
  readonly requestId: string;
  readonly server: string;
  readonly message: string;
}

/** How the person answers an MCP server's request for input: the page offers no form, so it can be declined or cancelled. */
export type InputAnswer = "decline" | "cancel";

/** What the page holds of a run it hosts: how much of the output it has read, the requests the person has still to answer, and what the CLI asked it to show. */
export interface HostState {
  /** How many characters of standard output have been read: a line is read once it is complete. */
  readonly read: number;
  readonly pending: readonly PermissionRequest[];
  /** The MCP servers' requests for input the person has still to answer. */
  readonly inputs: readonly InputRequest[];
  /** What the page's MCP tool and the CLI's notifications asked the page to show, in order. */
  readonly shown: readonly string[];
  /** Lines the page has still to write to standard input. */
  readonly outbox: readonly string[];
  /** Whether the page has ended standard input: the CLI finishes what it has and exits, and nothing more is written. */
  readonly ended: boolean;
}

/** The answer the person gives a permission request. */
export type PermissionAnswer = "allow" | "deny";

const recordSchema = z.record(z.string(), z.unknown());

const controlRequestSchema = z.looseObject({
  type: z.literal("control_request"),
  request_id: z.string(),
  request: z.looseObject({ subtype: z.string() }),
});

const cancelSchema = z.looseObject({
  type: z.literal("control_cancel_request"),
  request_id: z.string(),
});

const canUseToolSchema = z.looseObject({
  subtype: z.literal("can_use_tool"),
  tool_name: z.string(),
  input: recordSchema,
});

const mcpMessageSchema = z.looseObject({
  subtype: z.literal("mcp_message"),
  server_name: z.string(),
  message: z.looseObject({
    method: z.string(),
    id: z.union([z.string(), z.number()]).optional(),
    params: recordSchema.optional(),
  }),
});

const elicitationSchema = z.looseObject({
  subtype: z.literal("elicitation"),
  mcp_server_name: z.string(),
  message: z.string(),
});

const hookCallbackSchema = z.looseObject({
  subtype: z.literal("hook_callback"),
  callback_id: z.string(),
  input: recordSchema,
});

const notifyArgumentsSchema = z.looseObject({ text: z.string() });

/** One JSON object as a line of the host's input. */
function line(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

/** The line that hands the CLI a message from the person. */
export function userMessageLine(text: string): string {
  return line({
    type: "user",
    message: { role: "user", content: text },
    parent_tool_use_id: null,
    session_id: "",
  });
}

/** The page's `initialize` request, written before the first message: it declares the page's MCP server and a hook callback for the CLI's notifications. */
export function initializeLine(): string {
  return line({
    type: "control_request",
    request_id: INITIALIZE_REQUEST,
    request: {
      subtype: "initialize",
      hooks: { Notification: [{ hookCallbackIds: [NOTIFICATION_CALLBACK] }] },
      sdkMcpServers: [PAGE_SERVER],
    },
  });
}

/** A successful control response to `requestId`. */
function success(requestId: string, response: unknown): string {
  return line({
    type: "control_response",
    response: { subtype: "success", request_id: requestId, response },
  });
}

/** A failed control response to `requestId`, so the CLI does not wait on a request the page does not serve. */
function failure(requestId: string, error: string): string {
  return line({
    type: "control_response",
    response: { subtype: "error", request_id: requestId, error },
  });
}

/** The JSON-RPC answer of the page's MCP server to one message, and the text a tool call asked the page to show. A notification has no id and is acknowledged with an empty result, as the SDK's own in-process servers are. */
function serveMcp(message: z.infer<typeof mcpMessageSchema>["message"]): {
  readonly answer: unknown;
  readonly shown?: string;
} {
  const id = message.id ?? 0;
  const reply = (result: unknown): { answer: unknown } => ({
    answer: { jsonrpc: "2.0", id, result },
  });
  switch (message.method) {
    case "initialize":
      return reply({
        protocolVersion: message.params?.["protocolVersion"] ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: PAGE_SERVER, version: "1.0.0" },
      });
    case "tools/list":
      return reply({
        tools: [
          {
            name: NOTIFY_TOOL,
            description: "Shows a line of text to the person in the page.",
            inputSchema: {
              type: "object",
              properties: { text: { type: "string", description: "The text to show." } },
              required: ["text"],
            },
          },
        ],
      });
    case "tools/call": {
      const args = notifyArgumentsSchema.safeParse(message.params?.["arguments"]);
      if (message.params?.["name"] !== NOTIFY_TOOL || !args.success) {
        return {
          answer: {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: `the page serves only ${NOTIFY_TOOL} with a text` },
          },
        };
      }

      return {
        ...reply({ content: [{ type: "text", text: "shown to the person" }] }),
        shown: args.data.text,
      };
    }
    default:
      return reply({});
  }
}

/** A host that has read nothing, answered nothing and has its `initialize` request and the first message to write. */
export function startHost(prompt: string): HostState {
  return {
    read: 0,
    pending: [],
    inputs: [],
    shown: [],
    outbox: [initializeLine(), ...(prompt === "" ? [] : [userMessageLine(prompt)])],
    ended: false,
  };
}

/** The host after one line of the CLI's output: a permission request waits for the person, a request the page serves is answered, a cancelled request is dropped, and every other line is left alone. */
function readLine(host: HostState, text: string): HostState {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return host;
  }
  const cancel = cancelSchema.safeParse(value);
  if (cancel.success) {
    return {
      ...host,
      pending: host.pending.filter((request) => request.requestId !== cancel.data.request_id),
      inputs: host.inputs.filter((request) => request.requestId !== cancel.data.request_id),
    };
  }
  const control = controlRequestSchema.safeParse(value);
  if (!control.success) return host;
  const id = control.data.request_id;
  const { request } = control.data;
  const permission = canUseToolSchema.safeParse(request);
  if (permission.success) {
    return {
      ...host,
      pending: [
        ...host.pending,
        { requestId: id, toolName: permission.data.tool_name, input: permission.data.input },
      ],
    };
  }
  const input = elicitationSchema.safeParse(request);
  if (input.success) {
    return {
      ...host,
      inputs: [
        ...host.inputs,
        { requestId: id, server: input.data.mcp_server_name, message: input.data.message },
      ],
    };
  }
  const mcp = mcpMessageSchema.safeParse(request);
  if (mcp.success && mcp.data.server_name === PAGE_SERVER) {
    const served = serveMcp(mcp.data.message);

    return {
      ...host,
      shown: served.shown === undefined ? host.shown : [...host.shown, served.shown],
      outbox: [...host.outbox, success(id, { mcp_response: served.answer })],
    };
  }
  const hook = hookCallbackSchema.safeParse(request);
  if (hook.success && hook.data.callback_id === NOTIFICATION_CALLBACK) {
    const message = hook.data.input["message"];

    return {
      ...host,
      shown: typeof message === "string" ? [...host.shown, message] : host.shown,
      outbox: [...host.outbox, success(id, {})],
    };
  }

  return {
    ...host,
    outbox: [...host.outbox, failure(id, `the page does not serve ${request.subtype} requests`)],
  };
}

/** The host after the CLI's standard output so far: each complete line it has not read yet is read once. */
export function readOutput(host: HostState, stdout: string): HostState {
  const end = stdout.lastIndexOf("\n") + 1;
  if (end <= host.read) return host;

  return stdout
    .slice(host.read, end)
    .split("\n")
    .filter((text) => text.trim() !== "")
    .reduce(readLine, { ...host, read: end });
}

/** The host once the person has answered the permission request `requestId`: allowed, the tool runs with the input it asked for; denied, the CLI is told the person declined. An answer to a request no longer pending changes nothing. */
export function answerPermission(
  host: HostState,
  requestId: string,
  answer: PermissionAnswer,
): HostState {
  const request = host.pending.find((pending) => pending.requestId === requestId);
  if (request === undefined) return host;

  return {
    ...host,
    pending: host.pending.filter((pending) => pending !== request),
    outbox: [
      ...host.outbox,
      success(
        requestId,
        answer === "allow"
          ? { behavior: "allow", updatedInput: request.input }
          : { behavior: "deny", message: "The person declined this in the page." },
      ),
    ],
  };
}

/** The host once the person has declined or cancelled the MCP server's request for input `requestId`; an answer to a request no longer waiting changes nothing. */
export function answerInput(host: HostState, requestId: string, answer: InputAnswer): HostState {
  const request = host.inputs.find((input) => input.requestId === requestId);
  if (request === undefined) return host;

  return {
    ...host,
    inputs: host.inputs.filter((input) => input !== request),
    outbox: [...host.outbox, success(requestId, { action: answer })],
  };
}

/** The host with another message from the person to write; none once the input has ended. */
export function sendMessage(host: HostState, text: string): HostState {
  return host.ended ? host : { ...host, outbox: [...host.outbox, userMessageLine(text)] };
}

/** The host once the person has ended the input: whatever is still in the outbox is written first, then standard input ends. */
export function endInput(host: HostState): HostState {
  return { ...host, ended: true };
}

/** The host once its outbox has been written. */
export function written(host: HostState, count: number): HostState {
  return { ...host, outbox: host.outbox.slice(count) };
}
