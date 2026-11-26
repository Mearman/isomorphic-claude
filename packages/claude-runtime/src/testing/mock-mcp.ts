import type { ServerResponse } from "node:http";
import { z } from "zod";
import { CORS, sendJson } from "./mock-http.ts";
import type { McpOAuth } from "./mock-oauth.ts";

/** One tool the mock's MCP server offers. */
export interface McpTool {
  readonly name: string;
  readonly description: string;
  /** The text a call returns. */
  readonly output: string;
  /** How long a call is held before it is answered, in milliseconds. Defaults to none. */
  readonly delayMs?: number;
}

/** The MCP server the mock serves at `/mcp`. */
export interface McpServer {
  readonly tools: readonly McpTool[];
  /** How long `initialize` is held before it is answered, in milliseconds, so a connection that gives up sooner fails. Defaults to none. */
  readonly initializeDelayMs?: number;
  /** Makes the server one an OAuth sign-in guards: `/mcp` answers 401 with a pointer to its protected-resource metadata until a request carries `Bearer <accessToken>`, and the mock is the authorisation server too (see `MCP_OAUTH_PREFIX`): its metadata, a client registration, an authorisation endpoint that redirects straight back with a code, and a token endpoint that trades the code for the access token. */
  readonly oauth?: McpOAuth;
}

/** The parts of an MCP JSON-RPC message the mock reads. */
export const rpcSchema = z.looseObject({
  method: z.string(),
  id: z.union([z.string(), z.number()]).optional(),
  params: z
    .looseObject({ name: z.string().optional(), protocolVersion: z.string().optional() })
    .optional(),
});

/** The path the mock serves its MCP server at. */
export const MCP_PATH = "/mcp";
const ACCEPTED = 202;
const METHOD_NOT_ALLOWED = 405;
const MCP_PROTOCOL_VERSION = "2025-06-18";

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
}

/** Answers one request to the mock's MCP server: JSON-RPC over POST, each reply one JSON object, notifications accepted with no body. */
export function serveMcp(
  response: ServerResponse,
  { method, raw, server, timers }: Readonly<McpRequest>,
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
  if (rpc === "tools/list") {
    reply({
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
    reply({ content: [{ type: "text", text: tool?.output ?? "unknown tool" }] }, tool?.delayMs);

    return;
  }
  reply({});
}
