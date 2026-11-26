import type { ServerResponse } from "node:http";
import { z } from "zod";
import { CORS, sendJson } from "./mock-http.ts";

/** One tool the mock's MCP server offers. */
export interface McpTool {
  readonly name: string;
  readonly description: string;
  /** The text a call returns. */
  readonly output: string;
  /** How long a call is held before it is answered, in milliseconds. Defaults to none. */
  readonly delayMs?: number;
  /** Answers a call from a client that declares the tasks extension with a task that completes this long after it, in milliseconds, whose result the client reads with `tasks/get`. Only a server with `tasks` set is asked for one. */
  readonly taskMs?: number;
}

/** The MCP server the mock serves at `/mcp`. */
export interface McpServer {
  readonly tools: readonly McpTool[];
  /** Speaks protocol revision 2026-07-28 and its tasks extension: it answers `server/discover` and `tasks/get`, and a tool with `taskMs` runs as a task. Unset: `server/discover` gets an empty result, so a client falls back to `initialize`. */
  readonly tasks?: true;
  /** How long `initialize` is held before it is answered, in milliseconds, so a connection that gives up sooner fails. Defaults to none. */
  readonly initializeDelayMs?: number;
}

/** The parts of an MCP JSON-RPC message the mock reads. */
export const rpcSchema = z.looseObject({
  method: z.string(),
  id: z.union([z.string(), z.number()]).optional(),
  params: z
    .looseObject({
      name: z.string().optional(),
      protocolVersion: z.string().optional(),
      taskId: z.string().optional(),
      _meta: z
        .looseObject({
          "io.modelcontextprotocol/clientCapabilities": z
            .looseObject({ extensions: z.record(z.string(), z.unknown()).optional() })
            .optional(),
        })
        .optional(),
    })
    .optional(),
});

/** The path the mock serves its MCP server at. */
export const MCP_PATH = "/mcp";
const ACCEPTED = 202;
const METHOD_NOT_ALLOWED = 405;
const MCP_PROTOCOL_VERSION = "2025-06-18";
const TASKS_PROTOCOL_VERSION = "2026-07-28";
const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
/** How long a client is told it may keep what the server lists, in milliseconds. */
const LIST_TTL_MS = 60_000;
/** How long a client is told to wait between two reads of a task, in milliseconds. */
const TASK_POLL_MS = 500;
/** How long a client is told a task is kept, in milliseconds. */
const TASK_TTL_MS = 600_000;

/** A task the server has created: its id, when it was created and completes, and the text its call returns. */
interface McpTask {
  readonly taskId: string;
  readonly createdAt: number;
  readonly completesAt: number;
  readonly output: string;
}

/** The fields of a task as the extension reports them. */
function taskFields({ taskId, createdAt }: Readonly<McpTask>, status: "working" | "completed") {
  return {
    taskId,
    status,
    createdAt: new Date(createdAt).toISOString(),
    lastUpdatedAt: new Date().toISOString(),
    ttlMs: TASK_TTL_MS,
    pollIntervalMs: TASK_POLL_MS,
  };
}

/** The result of a tool call that returned `output`. */
function callResult(output: string): object {
  return { content: [{ type: "text", text: output }] };
}

/** The JSON in `raw`, or undefined when it does not parse. */
export function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/** One request to the mock's MCP server, with the server it is for and the timers the mock clears on close. */
interface McpRequest {
  readonly method: string;
  readonly raw: string;
  readonly server: Readonly<McpServer>;
  readonly timers: Set<NodeJS.Timeout>;
  /** The tasks the server has created, by id, kept for as long as the mock runs. */
  readonly tasks: Map<string, McpTask>;
}

/** Answers one request to the mock's MCP server: JSON-RPC over POST, each reply one JSON object, notifications accepted with no body. */
export function serveMcp(
  response: ServerResponse,
  { method, raw, server, timers, tasks }: Readonly<McpRequest>,
): void {
  if (method !== "POST") {
    response.writeHead(METHOD_NOT_ALLOWED, { allow: "POST", ...CORS });
    response.end();

    return;
  }
  const parsed = rpcSchema.safeParse(safeJson(raw));
  if (!parsed.success || parsed.data.id === undefined) {
    response.writeHead(ACCEPTED, CORS);
    response.end();

    return;
  }
  const { id, method: rpc, params } = parsed.data;
  const reply = (result: object, delayMs = 0): void => {
    const send = (): void => {
      sendJson(response, { jsonrpc: "2.0", id, result });
    };
    if (delayMs <= 0) {
      send();

      return;
    }
    const timer = setTimeout(() => {
      timers.delete(timer);
      send();
    }, delayMs);
    timers.add(timer);
  };
  if (rpc === "initialize") {
    reply(
      {
        protocolVersion: params?.protocolVersion ?? MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "mock-mcp", version: "1.0.0" },
      },
      server.initializeDelayMs,
    );

    return;
  }
  // Every result of the tasks revision names its type; a client of an earlier revision ignores the extra field.
  const complete = server.tasks === true ? { resultType: "complete" } : {};
  const cached = server.tasks === true ? { ttlMs: LIST_TTL_MS, cacheScope: "private" } : {};
  if (rpc === "server/discover" && server.tasks === true) {
    reply({
      ...complete,
      ...cached,
      supportedVersions: [TASKS_PROTOCOL_VERSION],
      capabilities: { tools: {}, extensions: { [TASKS_EXTENSION]: {} } },
      _meta: {
        "io.modelcontextprotocol/serverInfo": { name: "mock-mcp", version: "1.0.0" },
      },
    });

    return;
  }
  if (rpc === "tasks/get") {
    const task = tasks.get(params?.taskId ?? "");
    if (task === undefined) {
      reply({});

      return;
    }
    const done = Date.now() >= task.completesAt;
    reply({
      ...complete,
      ...taskFields(task, done ? "completed" : "working"),
      ...(done ? { result: { ...complete, ...callResult(task.output) } } : {}),
    });

    return;
  }
  if (rpc === "tools/list") {
    reply({
      ...complete,
      ...cached,
      tools: server.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: { type: "object", properties: {} },
      })),
    });

    return;
  }
  if (rpc === "tools/call") {
    const tool = server.tools.find((candidate) => candidate.name === params?.name);
    const declared =
      params?._meta?.["io.modelcontextprotocol/clientCapabilities"]?.extensions?.[
        TASKS_EXTENSION
      ] !== undefined;
    if (tool?.taskMs !== undefined && server.tasks === true && declared) {
      const createdAt = Date.now();
      const task: McpTask = {
        taskId: `task-${String(tasks.size + 1)}`,
        createdAt,
        completesAt: createdAt + tool.taskMs,
        output: tool.output,
      };
      tasks.set(task.taskId, task);
      reply({ resultType: "task", ...taskFields(task, "working") });

      return;
    }
    reply({ ...complete, ...callResult(tool?.output ?? "unknown tool") }, tool?.delayMs);

    return;
  }
  reply({});
}
