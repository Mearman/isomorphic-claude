import http from "node:http";
import https from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";
import { z } from "zod";
import { WebSocketServer } from "ws";
import {
  bridgeMessageSchema,
  CLOSE_NOT_LISTENING,
  LOOPBACK_PREFIX,
  type BridgeMessage,
} from "claude-runtime/host/loopback-bridge.ts";
import { AGENT_PREFIX } from "claude-runtime/host/machine.ts";
import {
  isAnthropicHost,
  isLoopbackName,
  isUnder,
  RELAY_HEADER,
  RELAY_PREFIX,
  RELAY_REDIRECT,
  RELAYED_LOCATION,
  RELAY_SCHEMES,
  type RelayScheme,
} from "claude-runtime/host/relay.ts";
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

/** Upstream reply headers without the isolation and relay headers, which the server owns. */
function withoutIsolation(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  return Object.fromEntries(
    Object.entries(headers).filter(
      ([name]) => !isIsolationHeader(name) && name.toLowerCase() !== RELAY_HEADER,
    ),
  );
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

/** Serves an upgrade request: a WebSocket from this page's origin to the sandbox agent relay is relayed, one to the loopback bridge is bridged, and every other upgrade is refused with 403. */
export function handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
  const url = request.url ?? "/";
  if (isLoopbackBridgeUrl(url)) {
    const target = isSameOrigin(request) ? loopbackBridgeTarget(url) : undefined;
    if (target === undefined) refuseUpgrade(socket);
    else bridgeLoopback(request, socket, head, target.port);

    return;
  }
  const target = isAgentUrl(url) && isSameOrigin(request) ? agentTarget(url) : undefined;
  if (target === undefined) refuseUpgrade(socket);
  else proxyAgentUpgrade(request, socket, head, target);
}

const loopbackBridgeUrlSchema = relayUrlSchema(LOOPBACK_PREFIX);

/** Whether a request URL belongs to the loopback bridge, so a malformed one is refused. */
export function isLoopbackBridgeUrl(url: string): boolean {
  return url === LOOPBACK_PREFIX || url.startsWith(`${LOOPBACK_PREFIX}/`);
}

/** The port a loopback bridge URL (`/loopback/<port>`) names, under the gateway relay's guard: a decimal port from 1024 to 65535, on 127.0.0.1. */
export function loopbackBridgeTarget(url: string): GatewayTarget | undefined {
  const parsed = loopbackBridgeUrlSchema.safeParse(url);

  return parsed.success ? parsed.data : undefined;
}

/** The most a WebSocket close reason may hold, in bytes. */
const MAX_CLOSE_REASON = 120;

/** The WebSocket server the bridges are upgraded to: it listens on nothing of its own. */
const bridgeSockets = new WebSocketServer({ noServer: true });

/**
 * Serves a loopback bridge (see `loopback-bridge.ts`): upgrades `request` to a WebSocket, listens on `port` of 127.0.0.1 for as long as it stays open, and carries each connection that port accepts over it, both ways. A port it cannot listen on (one in use) closes the WebSocket with `CLOSE_NOT_LISTENING` and the reason; closing either way stops the listener and ends its connections.
 */
export function bridgeLoopback(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  port: number,
): void {
  bridgeSockets.handleUpgrade(request, socket, head, (bridge) => {
    const connections = new Map<number, net.Socket>();
    let next = 0;
    const send = (message: Readonly<BridgeMessage>): void => {
      if (bridge.readyState === bridge.OPEN) bridge.send(JSON.stringify(message));
    };
    const listener = net.createServer((connection) => {
      const id = next;
      next += 1;
      connections.set(id, connection);
      send({ type: "open", id });
      connection.on("data", (chunk: Buffer) => {
        send({ type: "data", id, data: chunk.toString("base64") });
      });
      connection.on("end", () => {
        send({ type: "end", id });
      });
      connection.on("close", () => {
        connections.delete(id);
      });
      connection.on("error", () => {
        connection.destroy();
      });
    });
    listener.once("error", (error) => {
      bridge.close(CLOSE_NOT_LISTENING, error.message.slice(0, MAX_CLOSE_REASON));
    });
    listener.listen(port, GATEWAY_HOST);
    bridge.on("message", (raw: Buffer) => {
      const parsed = bridgeMessageSchema.safeParse(jsonOf(raw.toString("utf8")));
      if (!parsed.success) return;
      const connection = connections.get(parsed.data.id);
      if (parsed.data.type === "data") connection?.write(Buffer.from(parsed.data.data, "base64"));
      else if (parsed.data.type === "end") connection?.end();
    });
    bridge.on("close", () => {
      listener.close();
      for (const connection of connections.values()) connection.destroy();
    });
  });
}

/** A message's text read as JSON, or undefined when it is not JSON, which the bridge ignores as it ignores any message it does not know. */
function jsonOf(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** What the host relay may reach: Anthropic's hosts over https and this machine's loopback ports from 1024 to 65535 always (the server's own port never), the hosts the server's own configuration lists, and with `anyHost` every host. A page cannot change it: it is the server's setting, read when the server starts, and only a page of the server's own origin is relayed at all. */
export interface RelayPolicy {
  /** Hosts, by name, that the relay reaches besides Anthropic's and the loopback ones; a name stands for itself and every name under it. */
  readonly hosts: readonly string[];
  /** Whether the relay reaches every host. */
  readonly anyHost: boolean;
}

/** The relay's reach when the server's configuration names nothing more: Anthropic's hosts and the loopback ports. */
export const DEFAULT_RELAY_POLICY: RelayPolicy = { hosts: [], anyHost: false };

/** The settings that widen the relay, as the server's environment holds them: `RELAY_HOSTS`, host names separated by commas, and `RELAY_ANY_HOST=1` for every host. */
export const relayEnvironmentSchema = z.object({
  RELAY_HOSTS: z
    .string()
    .default("")
    .transform((hosts) =>
      hosts.split(",").flatMap((host) => (host.trim() === "" ? [] : [host.trim()])),
    ),
  RELAY_ANY_HOST: z.enum(["", "0", "1"]).default(""),
});

/** The relay policy the server's environment sets (see `relayEnvironmentSchema`); throws on a `RELAY_ANY_HOST` other than empty, `0` or `1`. */
export function relayPolicyFrom(
  environment: Readonly<Record<string, string | undefined>>,
): RelayPolicy {
  const settings = relayEnvironmentSchema.parse({
    RELAY_HOSTS: environment["RELAY_HOSTS"],
    RELAY_ANY_HOST: environment["RELAY_ANY_HOST"],
  });

  return { hosts: settings.RELAY_HOSTS, anyHost: settings.RELAY_ANY_HOST === "1" };
}

/** Where a host relay request goes: the scheme, the host and port, and the path with any query. */
export interface RelayTarget {
  readonly scheme: RelayScheme;
  /** The host as an address's hostname spells it, with brackets around an IPv6 address. */
  readonly host: string;
  /** The port, or undefined for the scheme's own. */
  readonly port: number | undefined;
  readonly path: string;
}

/** A relay request: the scheme, the authority, then an optional path or query. */
const RELAY_URL = new RegExp(`^${RELAY_PREFIX}/(https?)/([^/?#]+)([/?].*)?$`, "u");

/** Whether a request URL belongs to the host relay, so a malformed one is refused and not served as a file. */
export function isRelayUrl(url: string): boolean {
  return url === RELAY_PREFIX || url.startsWith(`${RELAY_PREFIX}/`);
}

/**
 * The target of a request URL of the form `/relay/<scheme>/<authority><path>`, or `undefined` when it is not one: an authority must be a host with an optional port and nothing else (no user name, password or path), as a URL parser reads it back.
 */
export function relayTarget(url: string): RelayTarget | undefined {
  const match = RELAY_URL.exec(url);
  const [, scheme, authority, rest] = match ?? [];
  if (scheme === undefined || authority === undefined) return undefined;
  const carried = RELAY_SCHEMES.find((known) => known === scheme);
  if (carried === undefined) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(`${carried}://${authority}`);
  } catch {
    return undefined;
  }
  if (parsed.host !== authority.toLowerCase() || parsed.hostname === "") return undefined;
  const path = rest ?? "/";

  return {
    scheme: carried,
    host: parsed.hostname,
    port: parsed.port === "" ? undefined : Number(parsed.port),
    path: path.startsWith("?") ? `/${path}` : path,
  };
}

/** The port an `http` address means when it names none. */
const HTTP_PORT = 80;
/** The port an `https` address means when it names none. */
const HTTPS_PORT = 443;

/** Whether the policy lets the relay reach `target`: a loopback port from 1024 to 65535 by either scheme, an Anthropic host over https, a listed host, or any host when the policy says so. */
export function isRelayed(policy: Readonly<RelayPolicy>, target: Readonly<RelayTarget>): boolean {
  if (policy.anyHost) return true;
  if (isLoopbackName(target.host)) {
    const port = target.port ?? (target.scheme === "https" ? HTTPS_PORT : HTTP_PORT);

    return port >= MIN_GATEWAY_PORT && port <= MAX_GATEWAY_PORT;
  }
  if (target.scheme === "https" && isAnthropicHost(target.host)) return true;

  return policy.hosts.some((host) => isUnder(target.host, host));
}

/** The message a refused host relay request is answered with. */
export const RELAY_REFUSAL = `refused: ${RELAY_PREFIX}/<scheme>/<host> reaches Anthropic's hosts over https, loopback ports from ${String(MIN_GATEWAY_PORT)} to ${String(MAX_GATEWAY_PORT)}, and the hosts the page server was started with`;

/** Replies 403 with the reason a host relay request was refused. */
export function refuseRelay(response: ServerResponse): void {
  response.writeHead(FORBIDDEN, { "content-type": "text/plain; charset=utf-8" });
  response.end(RELAY_REFUSAL);
}

/** The origin a target names, such as `https://api.anthropic.com` or `http://127.0.0.1:8080`. */
export function originOf(target: Readonly<RelayTarget>): string {
  return `${target.scheme}://${target.host}${target.port === undefined ? "" : `:${String(target.port)}`}`;
}

/**
 * Serves a host relay request: refuses one the URL or the policy does not admit, and relays the rest to the target's origin, or to the origin `upstreamOf` names in its place (a test's mock).
 */
export function handleRelay(
  request: IncomingMessage,
  response: ServerResponse,
  policy: Readonly<RelayPolicy>,
  upstreamOf: (target: Readonly<RelayTarget>) => string = originOf,
): void {
  const target = relayTarget(request.url ?? "/");
  if (
    target === undefined ||
    !isPageRequest(request) ||
    !isRelayed(policy, target) ||
    isServerItself(target, request.socket.localPort)
  ) {
    refuseRelay(response);

    return;
  }
  proxyToUpstream(request, response, new URL(upstreamOf(target)), target);
}

/**
 * Whether a relay request comes from a page of this server's own origin, or from a client that is not a browser page. A browser sends `origin` on a cross-origin request and on any that is not a GET or HEAD, and `sec-fetch-site` on every request it makes: a request either says comes from another site (a page the person has open elsewhere, an image or a form that names the relay) is refused, so no other site can make the server send requests for it. A client that sends neither is not a browser and is let through, as the agent relay lets it.
 */
export function isPageRequest(request: Readonly<Pick<IncomingMessage, "headers">>): boolean {
  const site = request.headers["sec-fetch-site"];

  return isSameOrigin(request) && (site === undefined || site === "same-origin" || site === "none");
}

/** Whether `target` is this server's own port on the loopback, which would make the relay ask itself and loop. */
export function isServerItself(
  target: Readonly<RelayTarget>,
  serverPort: number | undefined,
): boolean {
  const port = target.port ?? (target.scheme === "https" ? HTTPS_PORT : HTTP_PORT);

  return serverPort !== undefined && isLoopbackName(target.host) && port === serverPort;
}

/**
 * A reply's `location` as the page must follow it: an address the relay carries is rewritten to its relay path, read against the address that was asked for, so a redirect stays on the page's origin; any other is left as it is.
 */
export function relayedLocation(location: string, target: Readonly<RelayTarget>): string {
  const asked = new URL(target.path, originOf(target));
  let next: URL;
  try {
    next = new URL(location, asked);
  } catch {
    return location;
  }
  const scheme = next.protocol.slice(0, -1);

  return RELAY_SCHEMES.some((carried) => carried === scheme)
    ? `${RELAY_PREFIX}/${scheme}/${next.host}${next.pathname}${next.search}`
    : location;
}

/** Request headers the relay never forwards: the page's own origin and storage (the API refuses a browser origin it has not been told to allow), hop-by-hop headers and anything the browser adds about where the request came from. */
function isBrowserHeader(name: string): boolean {
  return (
    name === "origin" ||
    name === "referer" ||
    name === "cookie" ||
    name === "host" ||
    name === "connection" ||
    name === RELAY_REDIRECT ||
    name.startsWith("sec-") ||
    name.startsWith("x-forwarded-")
  );
}

/** Reply headers the relay never passes back: the isolation and relay headers, which the server owns, and cookies, which would be set on the page's own origin. */
function isDroppedReplyHeader(name: string): boolean {
  return isIsolationHeader(name) || name === RELAY_HEADER || name === "set-cookie";
}

/**
 * Relays `request` to `upstream` (the target's own origin, or a test's mock in its place) and streams the reply back unbuffered.
 * The host is fixed by `upstream`, never by the request, so the relay cannot reach anything else. The method, path, body and headers pass through (the key or token the CLI sends is the person's own, in `x-api-key` or `authorization`) except the browser's origin, referer, cookies and `sec-` headers, and `host` is rewritten to the target's. A reply's cookies are dropped and its `location` is rewritten to the relay (see `relayedLocation`), or, for a request that asked for `RELAY_REDIRECT: manual`, sent back as it came in `RELAYED_LOCATION`, so the redirect reaches the client unfollowed. An unreachable upstream answers 502 with the reason; the upstream request is destroyed when the client goes away.
 */
export function proxyToUpstream(
  request: IncomingMessage,
  response: ServerResponse,
  upstream: Readonly<URL>,
  target: Readonly<RelayTarget>,
): void {
  const manual = request.headers[RELAY_REDIRECT] === "manual";
  const send = upstream.protocol === "https:" ? https.request : http.request;
  const outgoing = send(
    {
      host: upstream.hostname,
      port: upstream.port === "" ? undefined : Number(upstream.port),
      path: target.path,
      method: request.method,
      headers: {
        ...Object.fromEntries(
          Object.entries(request.headers).filter(([name]) => !isBrowserHeader(name)),
        ),
        host: new URL(originOf(target)).host,
      },
    },
    (reply) => {
      const headers = Object.fromEntries(
        Object.entries(reply.headers).flatMap(([name, value]): [string, typeof value][] => {
          if (isDroppedReplyHeader(name)) return [];
          if (name === "location" && typeof value === "string") {
            return manual ? [[RELAYED_LOCATION, value]] : [[name, relayedLocation(value, target)]];
          }

          return [[name, value]];
        }),
      );
      response.writeHead(reply.statusCode ?? BAD_GATEWAY, reply.statusMessage, headers);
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
    response.end(`${new URL(originOf(target)).host} unreachable: ${error.message}`);
  });
  response.on("close", () => {
    outgoing.destroy();
  });
  request.pipe(outgoing);
}
