import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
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

/** A relay request: a decimal port without leading zeros, then an optional path or query. */
const GATEWAY_URL = /^\/gw\/([1-9]\d{0,4})(?:([/?].*))?$/;

/** A request URL for the gateway, validated into the port to connect to and the path to ask for there. */
const gatewayUrlSchema = z
  .string()
  .regex(GATEWAY_URL)
  .transform((url, context) => {
    const match = GATEWAY_URL.exec(url);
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
