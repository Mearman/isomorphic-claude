import http from "node:http";
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { text } from "node:stream/consumers";
import { createGunzip } from "node:zlib";
import { z } from "zod";
import { eventStreamFrame } from "./event-stream.ts";
import { CORS, OK, sendJson } from "./mock-http.ts";
import {
  MCP_PATH,
  rpcSchema,
  safeJson,
  serveMcp,
  type McpServer,
  type PendingRequests,
} from "./mock-mcp.ts";
import {
  formOf,
  MCP_OAUTH_PREFIX,
  OAUTH_TOKEN_PATH,
  serveMcpOAuth,
  tokenReply,
} from "./mock-oauth.ts";
import { serviceAnswer } from "./service-answers.ts";
import { summariseTools, type ToolSummary } from "./tool-summary.ts";
import { zipOf } from "./zip.ts";

/** Which scripted conversation the mock plays: a single text reply, or a walk through tool calls. */
export type MockScript = "text" | "tools";

/** The options of `startMockMessages`; each has a default. */
export interface MockOptions {
  /** `"text"` answers every request with text; `"tools"` walks the scripted tool calls first. Defaults to `"text"`. */
  script?: MockScript;
  /** How long to hold back the first reply to a request that carries tools, in milliseconds. Defaults to none. */
  delayFirstReplyMs?: number;
  /** The loopback port to listen on; 0 picks a free one. Defaults to 0. */
  port?: number;
  /** The directory the scripted tool calls work in. Defaults to `/work`. */
  workDir?: string;
  /** Holds back every reply to a request whose conversation already holds this many tool results, until the mock is closed: the run waits there, so a test can look at what it has done so far. Unset: no reply is held. */
  holdAfterResults?: number;
  /**
   * Chooses the tool call to make next, given what the conversation holds so far: with a `plan` the `"tools"` script follows it instead of the built-in walk, one call per turn, and answers `scripted-tools-done` once it returns undefined.
   */
  plan?: (context: Readonly<StepContext>) => Step | undefined;
  /**
   * Makes a request to `/v1/messages` fail, stall or be refused instead of being answered. It is called once per such request, in order, with the 1-based count of those requests so far and the request's summary, and returns what to do: `undefined` answers normally, and any other value is one of the shapes `Fault` describes.
   */
  fault?: (attempt: number, request: Readonly<RequestSummary>) => Fault | undefined;
  /** The text a request that carries tools is answered with in place of the script's own last reply, so a test can make the CLI draw a reply of a given shape, such as markdown or more lines than a screen holds. */
  reply?: string;
  /** The input token count a reply reports as its usage, where the CLI reads how full the conversation is (what drives compaction): one count for every reply, or a function of the 1-based count of requests to `/v1/messages` so far, so that only some replies fill the context. Defaults to a small fixed count. */
  inputTokens?: number | ((attempt: number) => number);
  /** The prompt-cache read count every reply reports in its usage (`cache_read_input_tokens`), as a reply that read the conversation from the prompt cache does: what the CLI reads to know its cache is warm. Unset: the usage names no cache read. */
  cacheReadTokens?: number;
  /** Answers Bedrock model requests: a streaming one (`/model/<id>/invoke-with-response-stream`) with the reply in AWS event-stream framing, the body a Bedrock client expects (`"eventstream"` names that framing in the `content-type` header and `"untyped"` leaves the header out), and a plain one (`/model/<id>/invoke`) with a JSON message; `fault` sees both. Unset: those paths get an empty JSON reply, which a Bedrock client rejects on its content type when it asked to stream. */
  bedrockStream?: "eventstream" | "untyped";
  /** Serves an MCP server over HTTP at `/mcp` (JSON-RPC in the Streamable HTTP transport, one JSON reply per request), offering these tools, so a run that declares it with `--mcp-config` connects and can call them. Unset: `/mcp` gets the same empty JSON reply as any other path. */
  mcp?: Readonly<McpServer>;
  /** Answers `GET /v1/models` with these model ids, each under the display name `<id> (mock)`, after `delayMs` milliseconds (none unless given). Unset: that path gets an empty JSON reply. */
  models?: { readonly ids: readonly string[]; readonly delayMs?: number };
  /** Serves a plugin archive at `/plugin.zip`: a ZIP of these files, by path. Unset: that path gets the same empty JSON reply as any other. */
  pluginZip?: Readonly<Record<string, string>>;
  /** Answers the OAuth token endpoint (`POST /v1/oauth/token`, where the sign-in service takes a refresh or a code and the federation exchange takes an identity token) as a service that accepts the grant: this access token, a refresh token, an hour's lifetime and the scopes the request asked for. Unset: that path gets the same empty JSON reply as any other, which no client takes for a token. */
  oauthToken?: string;
  /** Paths, without their query, whose requests the mock holds unanswered until it is closed, so a client's own deadline for them is what ends the wait. Unset: every path is answered. */
  holdPaths?: readonly string[];
  /** Feature flags the mock serves at `/api/eval/<client key>`, where Claude Code downloads its feature flags, by name with the value each takes. Unset: that path gets the same empty JSON reply as any other, and every flag keeps its built-in default. */
  features?: Readonly<Record<string, unknown>>;
}

/** What a faulted request gets instead of an answer. */
export type Fault =
  | {
      readonly status: number;
      readonly retryAfterSeconds?: number;
      /** The error the body names, `overloaded_error` with the message "mock fault" unless given. */
      readonly error?: { readonly type: string; readonly message: string };
      /** Further headers of the reply, such as the rate-limit headers a subscription's usage limit is reported in. */
      readonly headers?: Readonly<Record<string, string>>;
    }
  | { readonly stallMs: number }
  | {
      /** Answers with no content and the stop reason `refusal`, as a request a safety classifier flags is answered: `category` is the policy the stop details name. */
      readonly refusal: { readonly category: string };
    }
  | {
      /** Starts a streamed reply and then sends this error as the stream's `error` event, ending the reply there; a request that is not streamed is answered normally. */
      readonly errorMidStream: { readonly type: string; readonly message: string };
    }
  | {
      /** Sends the start of a streamed reply, then holds the rest back this long, so the connection goes quiet in the middle of a stream; a request that is not streamed is held as a whole. */
      readonly stallMidStreamMs: number;
    }
  | { readonly drop: true };

/** What a scripted tool call returned to the model. */
export interface ToolResult {
  readonly text: string;
  readonly isError: boolean;
}

/** What a plan sees of the conversation so far. */
export interface StepContext {
  /** The names of the tools the request offers the model. */
  readonly toolNames: readonly string[];
  /** The names of the tools the conversation lists as available through `ToolSearch` without offering them yet. */
  readonly deferredToolNames: readonly string[];
  /** The results of the tool calls made so far, in order, each in full. */
  readonly results: readonly ToolResult[];
  /** The mock's own origin, such as `http://127.0.0.1:41234`, for a step whose input names an address the mock serves. */
  readonly origin: string;
}

/** One scripted tool call. */
export interface Step {
  tool: string;
  input: Record<string, unknown>;
}

/** What the mock records of each request it receives, for a test to assert on. */
export interface RequestSummary extends ToolSummary {
  method: string;
  url: string;
  toolCount: number;
  /** For a request to the mock's MCP server: the JSON-RPC method and, on `initialize`, the protocol version the client offered. */
  rpc?: { readonly method: string; readonly protocolVersion?: string };
  /** The names of the tools the conversation lists as available through `ToolSearch` without offering them yet. */
  deferredToolNames: readonly string[];
  messageCount: number;
  /** The last few messages, as a compact line: role, then each block's type and a snippet. */
  shape: string;
  /** The text of every text block in every message, in order, one block per line and none cut short: where a test reads what the CLI put into the conversation, such as a skill body or a continuation prompt. */
  messageText: string;
  /** The content of the last message's first tool result, cut short, when it has one. */
  result?: string;
  /** Whether that tool result was an error. */
  resultIsError?: boolean;
  /** For a request to the OAuth token endpoint: the fields of its body, read as JSON or as a form. */
  form?: Readonly<Record<string, string>>;
  /** The credential headers the request carried, as sent: `x-api-key` for a key, `authorization` for a token. */
  auth: { readonly apiKey?: string; readonly authorization?: string };
  /** When the mock received the request, in milliseconds since the epoch. */
  receivedAt: number;
  /** Every header the request carried that had one value, by lower-case name. */
  headers: Readonly<Record<string, string>>;
  /** The body as text, decoded from gzip when it came compressed, for a request that is not to the messages endpoint (an OTLP export, a check the CLI makes); empty for a model request, whose fields are in `body`. */
  text: string;
  /** The fields of the request body that a test of a flag or variable reads: what the CLI asked the model for. */
  body: {
    readonly model?: string;
    readonly maxTokens?: number;
    /** The system prompt's text, its blocks joined. */
    readonly system: string;
    readonly thinking?: unknown;
    readonly temperature?: number;
    /** The `output_config` field, as sent. */
    readonly outputConfig?: unknown;
    /** How many `cache_control` markers the request carries, anywhere in its system, messages and tools. */
    readonly cacheControlCount: number;
    /** The `ttl` of every `cache_control` marker the request carries, in order; a marker without one contributes nothing. */
    readonly cacheControlTtls: readonly string[];
    /** The `metadata` field, as sent. */
    readonly metadata?: unknown;
  };
}

/** A running mock: its port, the requests it has seen so far and how to stop it. */
export interface MockMessages {
  port: number;
  requests: readonly RequestSummary[];
  /** The tool results of the latest request's conversation, in order, each in full. */
  toolResults: () => readonly ToolResult[];
  close: () => Promise<void>;
}

/** The text a request that carries tools is answered with in the text script, and after the tool steps in the tools script. */
export const TEXT_REPLY = "scripted-reply-ok";
export const TOOLS_DONE_REPLY = "scripted-tools-done";

/** The reply to a request that carries no tools, such as a title request. */
const PLAIN_REPLY = "x";

const LOOPBACK = "127.0.0.1";
const NO_CONTENT = 204;
const INPUT_TOKENS = 10;
const OUTPUT_TOKENS = 5;
/** A Vertex request path: the model and whether the call streams are in the path, not the body. */
const VERTEX_PATH =
  /^\/projects\/[^/]+\/locations\/[^/]+\/publishers\/anthropic\/models\/([^/:]+):(streamRawPredict|rawPredict)/u;
/** A Bedrock request path: the model is in the path, and the ending says whether the reply streams. */
const BEDROCK_PATH = /^\/model\/([^/]+)\/invoke(-with-response-stream)?(?:\?|$)/u;
const SHAPE_MESSAGES = 4;
const SHAPE_TEXT = 60;
const SHAPE_RESULT = 120;
const RESULT_LENGTH = 160;

/** A content block of a request message, as far as the summary reads it. */
const blockSchema = z.looseObject({
  type: z.string(),
  text: z.string().optional(),
  content: z.unknown().optional(),
  is_error: z.boolean().optional(),
});

/** The parts of a Messages request the mock reads. */
const requestSchema = z.looseObject({
  model: z.string().optional(),
  stream: z.boolean().optional(),
  max_tokens: z.number().optional(),
  temperature: z.number().optional(),
  thinking: z.unknown().optional(),
  output_config: z.unknown().optional(),
  metadata: z.unknown().optional(),
  system: z.union([z.string(), z.array(blockSchema)]).optional(),
  tools: z
    .array(
      z.looseObject({
        name: z.string().optional(),
        description: z.string().optional(),
        input_schema: z
          .looseObject({ properties: z.record(z.string(), z.unknown()).optional() })
          .optional(),
      }),
    )
    .optional(),
  messages: z
    .array(
      z.looseObject({
        role: z.string(),
        content: z.union([z.string(), z.array(blockSchema)]),
      }),
    )
    .optional(),
});

type MessagesRequest = z.output<typeof requestSchema>;
type Block = z.output<typeof blockSchema>;

/** A block of a scripted reply. */
type ReplyBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> };

/** The tool calls of the tools script, in order: they turn a.txt from "alpha" to "omega", search for it, and write b.txt. */
function stepsIn(workDir: string): readonly Step[] {
  return [
    { tool: "Read", input: { file_path: `${workDir}/a.txt` } },
    {
      tool: "Edit",
      input: { file_path: `${workDir}/a.txt`, old_string: "alpha", new_string: "omega" },
    },
    { tool: "Grep", input: { pattern: "omega", path: workDir, output_mode: "content" } },
    {
      tool: "Bash",
      input: { command: `echo shim-ok > ${workDir}/b.txt`, description: "write b.txt" },
    },
  ];
}

/** The request body as the mock understands it: an unparseable or unexpected body counts as an empty one. */
function parseRequest(raw: string): MessagesRequest {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return {};
  }
  const parsed = requestSchema.safeParse(json);

  return parsed.success ? parsed.data : {};
}

/** The blocks of a message: a string is one text block. */
function blocksOf(content: string | readonly Block[]): readonly Block[] {
  return typeof content === "string" ? [{ type: "text", text: content }] : content;
}

/** How many tool results the conversation already holds, which says how far the script has got. */
function toolResultCount(request: MessagesRequest): number {
  return (request.messages ?? []).reduce(
    (total, message) =>
      total + blocksOf(message.content).filter((block) => block.type === "tool_result").length,
    0,
  );
}

/** The text of a tool result's content: a string, or the text blocks of a list. */
function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return JSON.stringify(content);

  return content
    .map((part: unknown) => {
      const piece: unknown =
        typeof part === "object" && part !== null ? Reflect.get(part, "text") : part;

      return typeof piece === "string" ? piece : JSON.stringify(part);
    })
    .join("");
}

/** Every tool result the conversation holds, in order. */
function toolResultsOf(request: MessagesRequest): readonly ToolResult[] {
  return (request.messages ?? []).flatMap((message) =>
    blocksOf(message.content)
      .filter((block) => block.type === "tool_result")
      .map((block) => ({ text: textOfContent(block.content), isError: block.is_error === true })),
  );
}

const DEFERRED_HEADER = "deferred tools are now available via ToolSearch";

/** The names of the deferred tools the conversation lists: the lines that follow the header the CLI puts in its first message, up to the blank line. */
function deferredToolNamesOf(request: MessagesRequest): readonly string[] {
  for (const message of request.messages ?? []) {
    for (const block of blocksOf(message.content)) {
      const body = block.text ?? "";
      const at = body.indexOf(DEFERRED_HEADER);
      if (at < 0) continue;
      const [, list = ""] = body.slice(at).split(/:\n/, 2);

      return (list.split(/\n\s*\n/, 1)[0] ?? "").split("\n").filter((line) => /^[\w]+$/.test(line));
    }
  }

  return [];
}

/** A compact description of one block, for the request summary. */
function describeBlock(block: Block): string {
  if (block.type === "tool_result") {
    const content = JSON.stringify(block.content).slice(0, SHAPE_RESULT);

    return `tool_result(${content}${block.is_error === true ? " ERROR" : ""})`;
  }
  if (block.type === "text") {
    return `text(${(block.text ?? "").slice(0, SHAPE_TEXT).replaceAll("\n", " ")})`;
  }

  return block.type;
}

/** How many times `key` appears as an object key anywhere inside `value`. */
function countKey(value: unknown, key: string): number {
  if (Array.isArray(value))
    return value.reduce<number>((sum, item) => sum + countKey(item, key), 0);
  if (typeof value !== "object" || value === null) return 0;

  return Object.entries(value).reduce(
    (sum, [name, item]) => sum + (name === key ? 1 : 0) + countKey(item, key),
    0,
  );
}

/** The `ttl` of every `cache_control` object found anywhere inside `value`, in document order. */
function cacheTtlsIn(value: unknown): readonly string[] {
  if (Array.isArray(value)) return value.flatMap((item) => cacheTtlsIn(item));
  if (typeof value !== "object" || value === null) return [];

  return Object.entries(value).flatMap(([name, item]) => {
    const ttl: unknown =
      name === "cache_control" && typeof item === "object" && item !== null
        ? Reflect.get(item, "ttl")
        : undefined;

    return [...(typeof ttl === "string" ? [ttl] : []), ...cacheTtlsIn(item)];
  });
}

/** The summary the mock records of a request. */
function summarise(
  method: string,
  url: string,
  request: MessagesRequest,
  headers: IncomingHttpHeaders,
): Omit<RequestSummary, "text"> {
  const messages = request.messages ?? [];
  const shape = messages
    .slice(-SHAPE_MESSAGES)
    .map((message) => `${message.role}:${blocksOf(message.content).map(describeBlock).join("+")}`)
    .join(" | ");
  const last = messages.at(-1);
  const result = last
    ? blocksOf(last.content).find((block) => block.type === "tool_result")
    : undefined;

  const apiKey = headers["x-api-key"];
  const authorization = headers.authorization;

  return {
    method,
    url,
    auth: {
      ...(typeof apiKey === "string" ? { apiKey } : {}),
      ...(typeof authorization === "string" ? { authorization } : {}),
    },
    receivedAt: Date.now(),
    headers: Object.fromEntries(
      Object.entries(headers).flatMap(([name, value]) =>
        typeof value === "string" ? [[name, value]] : [],
      ),
    ),
    body: {
      ...(request.model === undefined ? {} : { model: request.model }),
      ...(request.max_tokens === undefined ? {} : { maxTokens: request.max_tokens }),
      system:
        typeof request.system === "string"
          ? request.system
          : blocksOf(request.system ?? "")
              .map((block) => block.text ?? "")
              .join("\n"),
      ...(request.thinking === undefined ? {} : { thinking: request.thinking }),
      ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
      ...(request.output_config === undefined ? {} : { outputConfig: request.output_config }),
      ...(request.metadata === undefined ? {} : { metadata: request.metadata }),
      cacheControlCount: countKey(request, "cache_control"),
      cacheControlTtls: cacheTtlsIn(request),
    },
    toolCount: request.tools?.length ?? 0,
    ...summariseTools(request.tools ?? []),
    deferredToolNames: deferredToolNamesOf(request),
    messageCount: messages.length,
    shape,
    messageText: messages
      .flatMap((message) => blocksOf(message.content))
      .filter((block) => block.type === "text")
      .map((block) => block.text ?? "")
      .join("\n"),
    ...(result === undefined
      ? {}
      : {
          result: JSON.stringify(result.content).slice(0, RESULT_LENGTH),
          resultIsError: result.is_error === true,
        }),
  };
}

/** The usage field of a prompt-cache read, or none. */
function cacheRead(tokens: number | undefined): { cache_read_input_tokens?: number } {
  return tokens === undefined ? {} : { cache_read_input_tokens: tokens };
}

/** One server-sent event of a streamed reply. */
type StreamEvent = readonly [name: string, data: object];

/** The events of a streamed reply that holds `blocks`. */
function streamEvents(id: string, model: string, reply: Reply): readonly StreamEvent[] {
  const { blocks, stopReason, stopDetails, inputTokens, cacheReadTokens } = reply;
  const events: StreamEvent[] = [
    [
      "message_start",
      {
        type: "message_start",
        message: {
          id,
          type: "message",
          role: "assistant",
          model,
          content: [],
          stop_reason: null,
          usage: { input_tokens: inputTokens, output_tokens: 1, ...cacheRead(cacheReadTokens) },
        },
      },
    ],
  ];
  blocks.forEach((block, index) => {
    if (block.type === "text") {
      events.push(
        [
          "content_block_start",
          {
            type: "content_block_start",
            index,
            content_block: { type: "text", text: "" },
          },
        ],
        [
          "content_block_delta",
          {
            type: "content_block_delta",
            index,
            delta: { type: "text_delta", text: block.text },
          },
        ],
      );
    } else {
      events.push(
        [
          "content_block_start",
          {
            type: "content_block_start",
            index,
            content_block: { type: "tool_use", id: block.id, name: block.name, input: {} },
          },
        ],
        [
          "content_block_delta",
          {
            type: "content_block_delta",
            index,
            delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
          },
        ],
      );
    }
    events.push(["content_block_stop", { type: "content_block_stop", index }]);
  });
  events.push(
    [
      "message_delta",
      {
        type: "message_delta",
        delta: {
          stop_reason: stopReason,
          stop_sequence: null,
          ...(stopDetails === undefined ? {} : { stop_details: stopDetails }),
        },
        usage: { output_tokens: OUTPUT_TOKENS },
      },
    ],
    ["message_stop", { type: "message_stop" }],
  );

  return events;
}

/** A scripted reply: the message id, its blocks and why it stopped. */
interface Reply {
  id: string;
  blocks: readonly ReplyBlock[];
  stopReason: string;
  /** The `stop_details` the reply carries, as a refusal does. */
  stopDetails?: object;
  inputTokens: number;
  /** The prompt-cache read the usage reports, when the mock was given one. */
  cacheReadTokens?: number;
  /** An error that ends a streamed reply after its first event, in place of the rest. */
  streamError?: { readonly type: string; readonly message: string };
}

/** Answers a Messages request with `blocks`, as server-sent events when the request asked to stream and as one JSON message otherwise. */
/** How a streamed reply is held back, when it is: for how long after its first event, and the timers the server clears on close. */
interface Stall {
  readonly afterStartMs: number;
  readonly timers: Set<NodeJS.Timeout>;
  /** Frames each event as an AWS event-stream message instead of a server-sent event, naming the framing in the `content-type` header unless `"untyped"`. */
  readonly eventStream?: "eventstream" | "untyped";
}

function sendMessage(
  response: ServerResponse,
  request: MessagesRequest,
  reply: Reply,
  stall?: Stall,
): void {
  const { id, blocks, stopReason, stopDetails, inputTokens, cacheReadTokens, streamError } = reply;
  const model = request.model ?? "mock";
  if (request.stream === true) {
    response.writeHead(OK, {
      ...(stall?.eventStream === "untyped"
        ? {}
        : {
            "content-type":
              stall?.eventStream === "eventstream"
                ? "application/vnd.amazon.eventstream"
                : "text/event-stream",
          }),
      "cache-control": "no-cache",
      ...CORS,
    });
    const events =
      streamError === undefined
        ? streamEvents(id, model, reply)
        : [
            ...streamEvents(id, model, reply).slice(0, 1),
            ["error", { type: "error", error: streamError }] as const,
          ];
    const write = (list: typeof events): void => {
      for (const [name, data] of list) {
        response.write(
          stall?.eventStream !== undefined
            ? eventStreamFrame(data)
            : `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`,
        );
      }
    };
    if (stall !== undefined && stall.afterStartMs > 0) {
      write(events.slice(0, 1));
      const timer = setTimeout(() => {
        stall.timers.delete(timer);
        write(events.slice(1));
        response.end();
      }, stall.afterStartMs);
      stall.timers.add(timer);

      return;
    }
    write(events);
    response.end();

    return;
  }
  response.writeHead(OK, { "content-type": "application/json", ...CORS });
  response.end(
    JSON.stringify({
      id,
      type: "message",
      role: "assistant",
      model,
      content: blocks,
      stop_reason: stopReason,
      stop_sequence: null,
      ...(stopDetails === undefined ? {} : { stop_details: stopDetails }),
      usage: {
        input_tokens: inputTokens,
        output_tokens: OUTPUT_TOKENS,
        ...cacheRead(cacheReadTokens),
      },
    }),
  );
}

/**
 * Starts a deterministic stand-in for the Anthropic Messages API on loopback, with no model behind it.
 * A request without tools is answered `x`. With tools, the `"text"` script answers `scripted-reply-ok`, and the `"tools"` script first walks a Read, Edit, Grep and Bash tool call over `<workDir>/a.txt` and `<workDir>/b.txt` (one per tool result the conversation already holds), then answers `scripted-tools-done`.
 * Both the streamed (server-sent events) and the plain JSON form are spoken, `/v1/messages/count_tokens` is answered, and `delayFirstReplyMs` holds back only the first reply to a request that carries tools.
 * `requests` grows with each request received; `close` stops the server and any pending delayed reply.
 */
export async function startMockMessages(
  options: Readonly<MockOptions> = {},
): Promise<MockMessages> {
  const script = options.script ?? "text";
  const steps = stepsIn(options.workDir ?? "/work");
  /** The port the mock listens on, known once it is listening and before any request arrives. */
  const listening = { port: 0 };
  const requests: RequestSummary[] = [];
  const timers = new Set<NodeJS.Timeout>();
  const elicitations: PendingRequests = new Map();
  const tasks: Parameters<typeof serveMcp>[1]["tasks"] = new Map();
  let delayPending = (options.delayFirstReplyMs ?? 0) > 0;
  let messageCount = 0;
  let latestResults: readonly ToolResult[] = [];
  let attempts = 0;

  /** Chooses the reply for a Messages request. */
  const answer = (
    response: ServerResponse,
    request: MessagesRequest,
    {
      midStreamStallMs = 0,
      eventStream,
      refusal,
      streamError,
    }: {
      midStreamStallMs?: number;
      eventStream?: Stall["eventStream"];
      refusal?: { readonly category: string };
      streamError?: Reply["streamError"];
    } = {},
  ): void => {
    const stall: Stall = {
      afterStartMs: midStreamStallMs,
      timers,
      ...(eventStream === undefined ? {} : { eventStream }),
    };
    messageCount += 1;
    const id = `msg_mock${String(messageCount)}`;
    const common = {
      id,
      inputTokens:
        typeof options.inputTokens === "function"
          ? options.inputTokens(attempts)
          : (options.inputTokens ?? INPUT_TOKENS),
      ...(options.cacheReadTokens === undefined
        ? {}
        : { cacheReadTokens: options.cacheReadTokens }),
      ...(streamError === undefined ? {} : { streamError }),
    };
    if (refusal !== undefined) {
      sendMessage(
        response,
        request,
        {
          ...common,
          blocks: [],
          stopReason: "refusal",
          stopDetails: { type: "refusal", category: refusal.category, explanation: null },
        },
        stall,
      );

      return;
    }
    const hasTools = (request.tools?.length ?? 0) > 0;
    if (!hasTools) {
      sendMessage(
        response,
        request,
        { ...common, blocks: [{ type: "text", text: PLAIN_REPLY }], stopReason: "end_turn" },
        stall,
      );

      return;
    }
    const done = toolResultCount(request);
    const step =
      script === "tools"
        ? (options.plan?.({
            toolNames: summariseTools(request.tools ?? []).toolNames,
            deferredToolNames: deferredToolNamesOf(request),
            results: toolResultsOf(request),
            origin: `http://${LOOPBACK}:${String(listening.port)}`,
          }) ?? (options.plan === undefined ? steps[done] : undefined))
        : undefined;
    if (step !== undefined) {
      sendMessage(
        response,
        request,
        {
          ...common,
          blocks: [
            {
              type: "tool_use",
              id: `toolu_mock${String(done)}`,
              name: step.tool,
              input: step.input,
            },
          ],
          stopReason: "tool_use",
        },
        stall,
      );

      return;
    }
    const reply = options.reply ?? (script === "tools" ? TOOLS_DONE_REPLY : TEXT_REPLY);
    sendMessage(
      response,
      request,
      { ...common, blocks: [{ type: "text", text: reply }], stopReason: "end_turn" },
      stall,
    );
  };

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const method = request.method ?? "GET";
    const url = request.url ?? "/";
    if (method === "OPTIONS") {
      response.writeHead(NO_CONTENT, {
        ...CORS,
        "access-control-allow-headers": "*",
        "access-control-allow-methods": "*",
        "access-control-allow-private-network": "true",
      });
      response.end();

      return;
    }
    // A client that compresses its request body says so in `content-encoding`; the body is read as the JSON it carries either way, and the header stays in the summary.
    const raw = await text(
      request.headers["content-encoding"] === "gzip" ? request.pipe(createGunzip()) : request,
    );
    const sent = parseRequest(raw);
    const tokenPath = url.split("?")[0];
    const token =
      tokenPath === OAUTH_TOKEN_PATH || tokenPath === `${MCP_OAUTH_PREFIX}/token`
        ? formOf(raw)
        : undefined;
    const summary = {
      ...summarise(method, url, sent, request.headers),
      ...(token === undefined ? {} : { form: token }),
      text: url.startsWith("/v1/messages") ? "" : raw,
    };
    const rpc =
      options.mcp !== undefined && url.split("?")[0] === MCP_PATH
        ? rpcSchema.safeParse(safeJson(raw))
        : undefined;
    requests.push(
      rpc?.success === true
        ? {
            ...summary,
            rpc: {
              method: rpc.data.method,
              ...(rpc.data.params?.protocolVersion === undefined
                ? {}
                : { protocolVersion: rpc.data.params.protocolVersion }),
            },
          }
        : summary,
    );
    if (options.oauthToken !== undefined && token !== undefined && tokenPath === OAUTH_TOKEN_PATH) {
      sendJson(response, tokenReply(options.oauthToken, token["scope"] ?? "user:inference"));

      return;
    }
    if (options.pluginZip !== undefined && url.split("?")[0] === "/plugin.zip") {
      response.writeHead(OK, { "content-type": "application/zip", ...CORS });
      response.end(zipOf(options.pluginZip));

      return;
    }
    const oauth = options.mcp?.oauth;
    if (
      oauth !== undefined &&
      serveMcpOAuth(request, response, { url, raw, oauth, mcpPath: MCP_PATH })
    )
      return;
    if (options.models !== undefined && method === "GET" && url.split("?")[0] === "/v1/models") {
      const { ids, delayMs = 0 } = options.models;
      const timer = setTimeout(() => {
        timers.delete(timer);
        sendJson(response, {
          data: ids.map((id) => ({ type: "model", id, display_name: `${id} (mock)` })),
          has_more: false,
        });
      }, delayMs);
      timers.add(timer);

      return;
    }
    if (options.mcp !== undefined && url.split("?")[0] === MCP_PATH) {
      serveMcp(response, {
        method,
        raw,
        server: options.mcp,
        timers,
        pending: elicitations,
        tasks,
      });

      return;
    }
    const bedrock = options.bedrockStream !== undefined ? BEDROCK_PATH.exec(url) : null;
    const bedrockModel = bedrock?.[1];
    // A Bedrock client names the model in the path and streams by the path, not by body fields.
    const vertex = VERTEX_PATH.exec(url);
    // A Vertex client does the same, and streams when the path says `streamRawPredict`.
    const body: MessagesRequest =
      vertex === null
        ? bedrockModel === undefined
          ? sent
          : { ...sent, model: decodeURIComponent(bedrockModel), stream: bedrock?.[2] !== undefined }
        : {
            ...sent,
            model: decodeURIComponent(vertex[1] ?? ""),
            stream: vertex[2] === "streamRawPredict",
          };
    const framing = bedrockModel === undefined ? undefined : options.bedrockStream;
    if ((body.tools?.length ?? 0) > 0) latestResults = toolResultsOf(body);
    if (url.startsWith("/v1/messages/count_tokens")) {
      sendJson(response, { input_tokens: INPUT_TOKENS });

      return;
    }
    const pathOnly = url.split("?")[0] ?? url;
    if (options.holdPaths?.includes(pathOnly) === true) {
      // The reply is never sent: the held request stays open until the server is closed.
      return;
    }
    const service = serviceAnswer(url, options.features);
    if (service !== undefined) {
      sendJson(response, service);

      return;
    }
    if (bedrockModel === undefined && vertex === null && !url.startsWith("/v1/messages")) {
      sendJson(response, {});

      return;
    }
    attempts += 1;
    const fault = options.fault?.(attempts, summary);
    if (fault !== undefined && "status" in fault) {
      response.writeHead(fault.status, {
        "content-type": "application/json",
        ...(fault.retryAfterSeconds === undefined
          ? {}
          : { "retry-after": String(fault.retryAfterSeconds) }),
        ...fault.headers,
        ...CORS,
      });
      response.end(
        JSON.stringify({
          type: "error",
          error: fault.error ?? { type: "overloaded_error", message: "mock fault" },
        }),
      );

      return;
    }
    if (fault !== undefined && "drop" in fault) {
      response.destroy();

      return;
    }
    if (fault !== undefined && "refusal" in fault) {
      answer(response, body, { refusal: fault.refusal, eventStream: framing });

      return;
    }
    if (fault !== undefined && "errorMidStream" in fault) {
      answer(response, body, { streamError: fault.errorMidStream, eventStream: framing });

      return;
    }
    if (fault !== undefined && "stallMidStreamMs" in fault) {
      answer(response, body, { midStreamStallMs: fault.stallMidStreamMs, eventStream: framing });

      return;
    }
    if (fault !== undefined && "stallMs" in fault) {
      const timer = setTimeout(() => {
        timers.delete(timer);
        answer(response, body, { eventStream: framing });
      }, fault.stallMs);
      timers.add(timer);

      return;
    }
    if (
      options.holdAfterResults !== undefined &&
      (body.tools?.length ?? 0) > 0 &&
      toolResultCount(body) >= options.holdAfterResults
    ) {
      // The reply is never sent: the held request stays open until the server is closed.
      return;
    }
    if (delayPending && (body.tools?.length ?? 0) > 0) {
      delayPending = false;
      const timer = setTimeout(() => {
        timers.delete(timer);
        answer(response, body, { eventStream: framing });
      }, options.delayFirstReplyMs);
      timers.add(timer);

      return;
    }
    answer(response, body, { eventStream: framing });
  };

  const server = http.createServer((request, response) => {
    handle(request, response).catch(() => {
      response.destroy();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, LOOPBACK, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("the mock server has no TCP address");
  }
  listening.port = address.port;

  return {
    port: address.port,
    requests,
    toolResults: () => latestResults,
    close: async () => {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    },
  };
}
