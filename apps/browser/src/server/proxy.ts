import http from "node:http";
import https from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";
import { z } from "zod";
import { AGENT_PREFIX } from "claude-runtime/host/machine.ts";
import {
  NODE_HTTP_PREFIX,
  RELAYED_LOCATION,
  relayTargetOf,
} from "claude-runtime/host/node-http-relay.ts";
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

/** Reply headers rewritten for the Node http relay: a redirect's `location` goes back as `x-relayed-location`, so the browser's fetch returns the redirect to Node's client instead of following it, and `set-cookie` is dropped, since the page's origin must not keep another host's cookies. */
function forNodeClient(headers: http.OutgoingHttpHeaders): http.OutgoingHttpHeaders {
  return Object.fromEntries(
    Object.entries(headers).flatMap(([name, value]) => {
      if (name === "set-cookie") return [];

      return [[name === "location" ? RELAYED_LOCATION : name, value]];
    }),
  );
}

/**
 * Relays `request` to `upstream` at `path` and streams the reply back unbuffered.
 * The host is fixed by `upstream`, never by the request. The method, path, body and headers pass through except the browser's origin, referer, cookies and `sec-` headers, and `host` is rewritten; the reply's headers pass through `replyHeaders`. An unreachable upstream answers 502 with the reason; the upstream request is destroyed when the client goes away.
 */
function relay(
  request: IncomingMessage,
  response: ServerResponse,
  {
    upstream,
    path,
    replyHeaders,
  }: Readonly<{
    upstream: Readonly<URL>;
    path: string;
    replyHeaders: (headers: http.OutgoingHttpHeaders) => http.OutgoingHttpHeaders;
  }>,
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
        replyHeaders(withoutIsolation(reply.headers)),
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
  relay(request, response, { upstream, path, replyHeaders: (headers) => headers });
}

/** The hosts the Node http relay reaches beyond Anthropic's own and this machine's loopback: those the server's own configuration lists, or any host at all. Nothing a page sends can change it. */
export interface NodeHttpPolicy {
  /** Host names, compared without case, that the relay also reaches. */
  readonly hosts: readonly string[];
  /** Whether the relay reaches any host. */
  readonly anyHost: boolean;
}

/** The policy of a server whose configuration names no other host: Anthropic's hosts and loopback only. */
export const DEFAULT_NODE_HTTP_POLICY: NodeHttpPolicy = { hosts: [], anyHost: false };

/** The domains whose hosts, and every subdomain's, are Anthropic's own. */
const ANTHROPIC_DOMAINS: readonly string[] = ["anthropic.com", "claude.com", "claude.ai"];

/** The address family `net.isIP` reports for an IPv4 address. */
const IPV4_FAMILY = 4;

/** Whether `hostname` is one of Anthropic's own hosts: one of `ANTHROPIC_DOMAINS` or a subdomain of one, compared without case. */
export function isAnthropicHost(hostname: string): boolean {
  const name = hostname.toLowerCase();

  return ANTHROPIC_DOMAINS.some((domain) => name === domain || name.endsWith(`.${domain}`));
}

/** Whether `hostname` (as a URL gives it, an IPv6 address in brackets) is this machine's loopback: `localhost`, 127.0.0.0/8 or ::1. */
function isLoopbackName(hostname: string): boolean {
  if (hostname === "localhost" || hostname === "[::1]") return true;
  const family = net.isIP(hostname);

  return family === IPV4_FAMILY && hostname.startsWith("127.");
}

/**
 * Whether the Node http relay may reach `target` under `policy`: an Anthropic host on any port, a loopback address on a port from 1024 to 65535 (the gateway relay's range) other than the server's own (`ownPort`, so the relay never relays to itself), a host the policy lists, or any host when the policy allows that.
 */
export function isRelayableTarget(
  target: Readonly<URL>,
  policy: Readonly<NodeHttpPolicy>,
  ownPort: number | undefined,
): boolean {
  const hostname = target.hostname.toLowerCase();
  if (isLoopbackName(hostname)) {
    const port = Number(
      target.port === "" ? (target.protocol === "https:" ? "443" : "80") : target.port,
    );

    return port >= MIN_GATEWAY_PORT && port <= MAX_GATEWAY_PORT && port !== ownPort;
  }
  if (policy.anyHost || isAnthropicHost(hostname)) return true;

  return policy.hosts.some((host) => host.toLowerCase() === hostname);
}

/** Whether a request URL belongs to the Node http relay, so a malformed one is refused and not served as a file. */
export function isNodeHttpUrl(url: string): boolean {
  return url === NODE_HTTP_PREFIX || url.startsWith(`${NODE_HTTP_PREFIX}/`);
}

/** The message a refused Node http relay request is answered with. */
export const NODE_HTTP_REFUSAL = `refused: ${NODE_HTTP_PREFIX}/<scheme>/<host>/<path> reaches only Anthropic's hosts, loopback ports from ${String(MIN_GATEWAY_PORT)} to ${String(MAX_GATEWAY_PORT)} and the hosts the server's configuration lists, and only from this page's own origin`;

/** Whether a request comes from this page's own origin: a browser names the site a request is sent from in `sec-fetch-site` and, for a cross-origin one, in `origin`, so a page of another site cannot use the relay. A request with neither is not from a browser page. */
function isFromThisPage(request: Readonly<Pick<IncomingMessage, "headers">>): boolean {
  const site = request.headers["sec-fetch-site"];

  return (site === undefined || site === "same-origin") && isSameOrigin(request);
}

/**
 * The address a Node http relay request may reach, or undefined when the relay refuses it: a well-formed relay address, from this page's own origin, for a target `isRelayableTarget` admits.
 */
export function nodeHttpTarget(
  request: Readonly<Pick<IncomingMessage, "headers" | "url">>,
  policy: Readonly<NodeHttpPolicy>,
  ownPort: number | undefined,
): URL | undefined {
  const target = relayTargetOf(request.url ?? "/");
  if (target === undefined || !isFromThisPage(request)) return undefined;

  return isRelayableTarget(target, policy, ownPort) ? target : undefined;
}

/** Replies 403 with the reason a Node http relay request was refused. */
export function refuseNodeHttp(response: ServerResponse): void {
  response.writeHead(FORBIDDEN, { "content-type": "text/plain; charset=utf-8" });
  response.end(NODE_HTTP_REFUSAL);
}

/**
 * Relays a Node http request to `target`, which the guard has admitted, and streams the reply back with `location` carried as `x-relayed-location` and `set-cookie` dropped. `upstream` is the origin connected to, the target's own unless a test names another.
 */
export function proxyNodeHttp(
  request: IncomingMessage,
  response: ServerResponse,
  target: Readonly<URL>,
  upstream: Readonly<URL>,
): void {
  relay(request, response, {
    upstream,
    path: `${target.pathname}${target.search}`,
    replyHeaders: forNodeClient,
  });
}
