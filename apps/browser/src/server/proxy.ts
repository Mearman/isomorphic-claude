import http from "node:http";
import https from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";
import { z } from "zod";
import { AGENT_PREFIX } from "claude-runtime/host/machine.ts";
import { ANTHROPIC_PREFIX, PLATFORM_HELLO_PATH } from "claude-runtime/host/scenario.ts";
import { isIsolationHeader } from "./isolation.ts";

/** The path prefix under which the server relays to a gateway on this machine. */
export const GATEWAY_PREFIX = "/gw";

/** The lowest port the proxy will reach: below it are the privileged ports of system services. */
export const MIN_GATEWAY_PORT = 1024;

/** The highest TCP port. */
export const MAX_GATEWAY_PORT = 65535;

/** The only host the proxy ever connects to, so it can never be used as an open relay. */
export const GATEWAY_HOST = "127.0.0.1";

/** The status of a reply for a request the proxy refuses. */
const FORBIDDEN = 403;

/** The status of a reply when the gateway cannot be reached or fails before answering. */
const BAD_GATEWAY = 502;

/** The message a refused request is answered with. */
export const REFUSAL = `refused: only ${GATEWAY_PREFIX}/<port> for a port from ${String(MIN_GATEWAY_PORT)} to ${String(MAX_GATEWAY_PORT)} on ${GATEWAY_HOST} is reachable`;

/** A relay request under `prefix`: a decimal port without leading zeros, then an optional path or query. */
function relayUrl(prefix: string): RegExp {
  return new RegExp(`^${prefix}/([1-9]\\d{0,4})(?:([/?].*))?$`, "u");
}

/** A request URL under `prefix`, validated into the loopback port to connect to and the path to ask for there. */
function relayUrlSchema(prefix: string): z.ZodType<{ port: number; path: string }, string> {
  const pattern = relayUrl(prefix);

  return z
    .string()
    .regex(pattern)
    .transform((url, context) => {
      const match = pattern.exec(url);
      const port = Number(match?.[1]);
      if (!(port >= MIN_GATEWAY_PORT && port <= MAX_GATEWAY_PORT)) {
        context.addIssue({
          code: "custom",
          message: `port ${String(port)} is outside ${String(MIN_GATEWAY_PORT)} to ${String(MAX_GATEWAY_PORT)}`,
        });

        return z.NEVER;
      }
      const rest = match?.[2] ?? "/";

      return { port, path: rest.startsWith("?") ? `/${rest}` : rest };
    });
}

const gatewayUrlSchema = relayUrlSchema(GATEWAY_PREFIX);

/** Where a relay request goes: a port on the gateway host and the path (with any query) to ask for there. */
export type GatewayTarget = z.output<typeof gatewayUrlSchema>;

/** Whether a request URL belongs to the relay, so a malformed one is refused and not served as a file. */
export function isGatewayUrl(url: string): boolean {
  return url === GATEWAY_PREFIX || url.startsWith(`${GATEWAY_PREFIX}/`);
}

/**
 * The target of a request URL of the form `/gw/<port>/<path>`, or `undefined` when the URL is not one the proxy may serve.
 * Only a decimal port from 1024 to 65535 is accepted, and the host is always 127.0.0.1, so a host-like path or a port outside the range is refused.
 */
export function gatewayTarget(url: string): GatewayTarget | undefined {
  const parsed = gatewayUrlSchema.safeParse(url);

  return parsed.success ? parsed.data : undefined;
}

/** Replies 403 with the reason a request was refused. */
export function refuse(response: ServerResponse): void {
  response.writeHead(FORBIDDEN, { "content-type": "text/plain; charset=utf-8" });
  response.end(REFUSAL);
}

/** Upstream reply headers without the isolation headers, which the server owns. */
function withoutIsolation(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !isIsolationHeader(name)));
}

/**
 * Relays `request` to the gateway at `target` and streams the reply back unbuffered, so server-sent events arrive as the gateway emits them.
 * The method, headers (with `host` rewritten) and body pass through; the upstream request is destroyed when the client goes away; a gateway that cannot be reached answers 502 with the reason.
 */
export function proxyToGateway(
  request: IncomingMessage,
  response: ServerResponse,
  target: Readonly<GatewayTarget>,
): void {
  const upstream = http.request(
    {
      host: GATEWAY_HOST,
      port: target.port,
      path: target.path,
      method: request.method,
      headers: { ...request.headers, host: `${GATEWAY_HOST}:${String(target.port)}` },
    },
    (reply) => {
      response.writeHead(
        reply.statusCode ?? BAD_GATEWAY,
        reply.statusMessage,
        withoutIsolation(reply.headers),
      );
      response.flushHeaders();
      reply.on("error", () => {
        response.destroy();
      });
      reply.pipe(response);
    },
  );
  upstream.on("error", (error) => {
    if (response.headersSent) {
      response.destroy();

      return;
    }
    response.writeHead(BAD_GATEWAY, { "content-type": "text/plain; charset=utf-8" });
    response.end(`gateway on port ${String(target.port)} unreachable: ${error.message}`);
  });
  response.on("close", () => {
    upstream.destroy();
  });
  request.pipe(upstream);
}

const agentUrlSchema = relayUrlSchema(AGENT_PREFIX);

/** Whether a request URL belongs to the sandbox agent relay, so a malformed one is refused and not served as a file. */
export function isAgentUrl(url: string): boolean {
  return (
    url === AGENT_PREFIX || url.startsWith(`${AGENT_PREFIX}/`) || url.startsWith(`${AGENT_PREFIX}?`)
  );
}

/**
 * The target of a WebSocket request URL of the form `/agent/<port>/<path>`, or `undefined` when the URL is not one the relay may serve. The guard is the gateway relay's: a decimal port from 1024 to 65535, always on 127.0.0.1.
 */
export function agentTarget(url: string): GatewayTarget | undefined {
  const parsed = agentUrlSchema.safeParse(url);

  return parsed.success ? parsed.data : undefined;
}

/** The message a refused agent relay request is answered with. */
export const AGENT_REFUSAL = `refused: only a WebSocket from this page's own origin to ${AGENT_PREFIX}/<port> for a port from ${String(MIN_GATEWAY_PORT)} to ${String(MAX_GATEWAY_PORT)} on ${GATEWAY_HOST} is relayed`;

/** Answers an upgrade request with 403 and the reason, then closes the connection. */
export function refuseUpgrade(socket: Duplex): void {
  socket.end(
    `HTTP/1.1 ${String(FORBIDDEN)} Forbidden\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: ${String(Buffer.byteLength(AGENT_REFUSAL))}\r\nconnection: close\r\n\r\n${AGENT_REFUSAL}`,
  );
}

/**
 * Whether an upgrade request comes from a page of this server's own origin. A browser lets any site open a WebSocket to any address and sends that site's origin with it, so without this check a page of any other site the person has open could reach a sandbox agent on this machine through the relay; a request without an origin is not from a browser page and is let through, the agent's token being what admits it.
 */
export function isSameOrigin(request: Readonly<Pick<IncomingMessage, "headers">>): boolean {
  const { origin, host } = request.headers;
  if (origin === undefined) return true;
  if (host === undefined) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

/** Request headers the agent relay does not forward: the browser's origin, referer and cookies, and the addresses of any proxy before this one. The upgrade and `sec-websocket-` headers pass, since they are the handshake. */
function isDroppedUpgradeHeader(name: string): boolean {
  return (
    name === "origin" ||
    name === "referer" ||
    name === "cookie" ||
    name === "host" ||
    name.startsWith("x-forwarded-")
  );
}

/**
 * Relays a WebSocket upgrade `request` to the sandbox agent at `target` and then joins the two connections byte for byte, so the agent sees the client's own handshake and every frame unchanged. The host is always 127.0.0.1. An agent that cannot be reached answers 502 with the reason; either side closing closes the other.
 */
export function proxyAgentUpgrade(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  target: Readonly<GatewayTarget>,
): void {
  const upstream = net.connect({ host: GATEWAY_HOST, port: target.port });
  const headers = Object.entries(request.headers).flatMap(([name, value]) =>
    isDroppedUpgradeHeader(name) || value === undefined
      ? []
      : (Array.isArray(value) ? value : [value]).map((one) => `${name}: ${one}`),
  );
  let joined = false;
  upstream.once("connect", () => {
    joined = true;
    upstream.write(
      [
        `${request.method ?? "GET"} ${target.path} HTTP/1.1`,
        `host: ${GATEWAY_HOST}:${String(target.port)}`,
        ...headers,
        "",
        "",
      ].join("\r\n"),
    );
    if (head.length > 0) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.once("error", (error) => {
    if (joined) {
      socket.destroy();

      return;
    }
    const message = `sandbox agent on port ${String(target.port)} unreachable: ${error.message}`;
    socket.end(
      `HTTP/1.1 ${String(BAD_GATEWAY)} Bad Gateway\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: ${String(Buffer.byteLength(message))}\r\nconnection: close\r\n\r\n${message}`,
    );
  });
  socket.once("error", () => {
    upstream.destroy();
  });
  socket.once("close", () => {
    upstream.destroy();
  });
  upstream.once("close", () => {
    socket.destroy();
  });
}

/** Serves an upgrade request: a WebSocket to the sandbox agent relay from this page's origin is relayed, and every other upgrade is refused with 403. */
export function handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
  const url = request.url ?? "/";
  const target = isAgentUrl(url) && isSameOrigin(request) ? agentTarget(url) : undefined;
  if (target === undefined) refuseUpgrade(socket);
  else proxyAgentUpgrade(request, socket, head, target);
}

/** The one host the Anthropic relay connects to unless a test names another. */
export const ANTHROPIC_UPSTREAM = "https://api.anthropic.com";

/** Whether a request URL belongs to the Anthropic relay, so a malformed one is refused and not served as a file. */
export function isAnthropicUrl(url: string): boolean {
  return (
    url === ANTHROPIC_PREFIX ||
    url.startsWith(`${ANTHROPIC_PREFIX}/`) ||
    url.startsWith(`${ANTHROPIC_PREFIX}?`)
  );
}

/** The path and query to ask the Anthropic upstream for, or `undefined` for a URL that is only the prefix. */
export function anthropicPath(url: string): string | undefined {
  const rest = url.slice(ANTHROPIC_PREFIX.length);
  if (rest === "") return undefined;

  return rest.startsWith("?") ? `/${rest}` : rest;
}

/** The host of the sign-in service whose connectivity address Claude Code asks on its first interactive start. */
export const PLATFORM_UPSTREAM = "https://platform.claude.com";

/** The one path the relay asks that service for. */
const PLATFORM_HELLO_UPSTREAM_PATH = "/v1/oauth/hello";

/** Whether a request URL names the relay of the sign-in service's connectivity address. */
export function isPlatformHelloUrl(url: string): boolean {
  return url.split("?", 1)[0] === PLATFORM_HELLO_PATH;
}

/**
 * Relays a `GET` or `HEAD` for the connectivity address of the sign-in service at `upstream`; any other method is refused with 403. The upstream path is fixed, whatever the request's query, so the relay reaches nothing else of that service.
 */
export function proxyPlatformHello(
  request: IncomingMessage,
  response: ServerResponse,
  upstream: Readonly<URL>,
): void {
  if (request.method !== "GET" && request.method !== "HEAD") {
    refuse(response);

    return;
  }
  proxyToAnthropic(request, response, upstream, PLATFORM_HELLO_UPSTREAM_PATH);
}

/** Request headers the relay never forwards: the page's own origin and storage (the API refuses a browser origin it has not been told to allow), hop-by-hop headers and anything the browser adds about where the request came from. */
function isBrowserHeader(name: string): boolean {
  return (
    name === "origin" ||
    name === "referer" ||
    name === "cookie" ||
    name === "host" ||
    name === "connection" ||
    name.startsWith("sec-") ||
    name.startsWith("x-forwarded-")
  );
}

/**
 * Relays `request` to an Anthropic service at `upstream` and streams the reply back unbuffered.
 * The host is fixed by `upstream`, never by the request, so the relay cannot reach anything else. The method, path, body and headers pass through (the key or token the CLI sends is the person's own, in `x-api-key` or `authorization`) except the browser's origin, referer, cookies and `sec-` headers, and `host` is rewritten. An unreachable upstream answers 502 with the reason; the upstream request is destroyed when the client goes away.
 */
export function proxyToAnthropic(
  request: IncomingMessage,
  response: ServerResponse,
  upstream: Readonly<URL>,
  path: string,
): void {
  const send = upstream.protocol === "https:" ? https.request : http.request;
  const outgoing = send(
    {
      host: upstream.hostname,
      port: upstream.port === "" ? undefined : Number(upstream.port),
      path,
      method: request.method,
      headers: {
        ...Object.fromEntries(
          Object.entries(request.headers).filter(([name]) => !isBrowserHeader(name)),
        ),
        host: upstream.host,
      },
    },
    (reply) => {
      response.writeHead(
        reply.statusCode ?? BAD_GATEWAY,
        reply.statusMessage,
        withoutIsolation(reply.headers),
      );
      response.flushHeaders();
      reply.on("error", () => {
        response.destroy();
      });
      reply.pipe(response);
    },
  );
  outgoing.on("error", (error) => {
    if (response.headersSent) {
      response.destroy();

      return;
    }
    response.writeHead(BAD_GATEWAY, { "content-type": "text/plain; charset=utf-8" });
    response.end(`${upstream.host} unreachable: ${error.message}`);
  });
  response.on("close", () => {
    outgoing.destroy();
  });
  request.pipe(outgoing);
}
