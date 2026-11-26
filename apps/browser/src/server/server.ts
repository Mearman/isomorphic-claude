import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isIP } from "node:net";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { ISOLATION_HEADERS } from "./isolation.ts";
import {
  ANTHROPIC_UPSTREAM,
  DEFAULT_NODE_HTTP_POLICY,
  anthropicPath,
  PLATFORM_UPSTREAM,
  gatewayTarget,
  handleUpgrade,
  isAnthropicUrl,
  isGatewayUrl,
  isNodeHttpUrl,
  isPlatformHelloUrl,
  nodeHttpTarget,
  proxyNodeHttp,
  proxyPlatformHello,
  proxyToAnthropic,
  proxyToGateway,
  refuse,
  refuseNodeHttp,
  type NodeHttpPolicy,
} from "./proxy.ts";

/** Where the server finds what it serves and which address it may listen on. */
export interface ServerOptions {
  /** The built page: `index.html`, `runner.html` and the hashed files under `assets/`. */
  pageDir: string;
  /** The address to listen on, which must be a loopback address. */
  host: string;
  /** The origin the `/anthropic` relay connects to, read for each request; defaults to the Anthropic API. Only a test names another. */
  anthropicUpstream?: () => string;
  /** The origin the `/platform-hello` relay connects to, read for each request; defaults to the sign-in service. Only a test names another. */
  platformUpstream?: () => string;
  /** The hosts the `/net` relay of Node http requests reaches beyond Anthropic's and loopback; by default none. It is the server's own setting: nothing a page sends changes it. */
  nodeHttp?: NodeHttpPolicy;
  /** The origin the `/net` relay connects to for a target its guard has admitted, read for each request; defaults to the target's own. Only a test names another, so that a request for a public host reaches a mock. */
  nodeHttpUpstream?: (target: Readonly<URL>) => string;
}

/** The options of `startServer`: the server's own and the port to listen on (0 picks a free one). */
export interface StartOptions extends ServerOptions {
  port: number;
}

/** A server that has started listening, and the address it holds. */
export interface RunningServer {
  server: http.Server;
  host: string;
  port: number;
}

const NOT_FOUND = 404;
const BAD_REQUEST = 400;
const FORBIDDEN = 403;
const METHOD_NOT_ALLOWED = 405;
const SERVER_ERROR = 500;
const OK = 200;

/** The content type of each file kind the server sends: text kinds carry their charset. */
const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
};

/** The content type for use with a file name, binary when its extension is not known. */
export function contentTypeOf(file: string): string {
  return CONTENT_TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream";
}

/** Whether `host` is an address of this machine's loopback interface: 127.0.0.0/8 or ::1. */
const IPV4 = 4;
const IPV6 = 6;

export function isLoopbackHost(host: string): boolean {
  const family = isIP(host);

  return (family === IPV4 && host.startsWith("127.")) || (family === IPV6 && host === "::1");
}

/** Throws unless `host` is a loopback address, so the server is never reachable from another machine. */
function assertLoopback(host: string): void {
  if (!isLoopbackHost(host)) {
    throw new Error(`refused to listen on ${host}: only a loopback address is allowed`);
  }
}

/** A file the request names, in a directory it may not leave. */
interface Resolved {
  dir: string;
  segments: readonly string[];
}

/** A rejected request path: it tried to leave its directory or was not valid. */
class RefusedPath extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** The decoded segments of the request path, refusing any that could leave the directory. */
function pathSegments(url: string): readonly string[] {
  const pathname = url.split(/[?#]/, 1)[0] ?? "";

  return pathname
    .split("/")
    .slice(1)
    .map((raw) => {
      let segment: string;
      try {
        segment = decodeURIComponent(raw);
      } catch {
        throw new RefusedPath(BAD_REQUEST, "malformed path");
      }
      if (
        segment === ".." ||
        segment === "." ||
        segment.includes("/") ||
        segment.includes("\\") ||
        segment.includes("\0")
      ) {
        throw new RefusedPath(FORBIDDEN, "path traversal refused");
      }

      return segment;
    });
}

/** Which directory and path under it a request URL names, or `undefined` for a URL the server does not serve. */
function route(url: string, options: Readonly<ServerOptions>): Resolved | undefined {
  const segments = pathSegments(url);
  const [first, ...rest] = segments;
  if (segments.length === 1 && first === "")
    return { dir: options.pageDir, segments: ["index.html"] };
  if (segments.length === 1 && first === "runner.html") return { dir: options.pageDir, segments };
  if (first === "assets" && rest.length > 0 && rest.every((segment) => segment !== "")) {
    return { dir: options.pageDir, segments };
  }

  return undefined;
}

/** The absolute path of a regular file under its directory, or `undefined` when it is missing or reached through a link that leaves the directory. */
async function locate(resolved: Resolved): Promise<string | undefined> {
  const root = await realpath(resolved.dir).catch(() => undefined);
  if (root === undefined) return undefined;
  const file = await realpath(path.join(root, ...resolved.segments)).catch(() => undefined);
  if (file === undefined || path.relative(root, file).startsWith("..")) return undefined;
  const info = await stat(file);

  return info.isFile() ? file : undefined;
}

/** Replies with a plain-text status. */
function reply(response: ServerResponse, status: number, message: string): void {
  response.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
  response.end(message);
}

/** The Anthropic API, which the relay reaches unless a test says otherwise. */
const defaultUpstream = (): string => ANTHROPIC_UPSTREAM;

/** The sign-in service, which its relay reaches unless a test says otherwise. */
const defaultPlatform = (): string => PLATFORM_UPSTREAM;

/** Serves a request: the gateway relay, the Anthropic relays, the Node http relay, or a file from the page directory. */
async function handle(
  request: IncomingMessage,
  response: ServerResponse,
  options: Readonly<ServerOptions>,
): Promise<void> {
  const url = request.url ?? "/";
  if (isNodeHttpUrl(url)) {
    const target = nodeHttpTarget(
      request,
      options.nodeHttp ?? DEFAULT_NODE_HTTP_POLICY,
      request.socket.localPort,
    );
    if (target === undefined) refuseNodeHttp(response);
    else {
      proxyNodeHttp(
        request,
        response,
        target,
        new URL(options.nodeHttpUpstream?.(target) ?? target.origin),
      );
    }

    return;
  }
  if (isGatewayUrl(url)) {
    const target = gatewayTarget(url);
    if (target === undefined) refuse(response);
    else proxyToGateway(request, response, target);

    return;
  }
  if (isAnthropicUrl(url)) {
    const upstreamPath = anthropicPath(url);
    if (upstreamPath === undefined) refuse(response);
    else {
      proxyToAnthropic(
        request,
        response,
        new URL((options.anthropicUpstream ?? defaultUpstream)()),
        upstreamPath,
      );
    }

    return;
  }
  if (isPlatformHelloUrl(url)) {
    proxyPlatformHello(request, response, new URL((options.platformUpstream ?? defaultPlatform)()));

    return;
  }
  const method = request.method ?? "GET";
  if (method !== "GET" && method !== "HEAD") {
    response.setHeader("allow", "GET, HEAD");
    reply(response, METHOD_NOT_ALLOWED, "method not allowed");

    return;
  }
  let resolved: Resolved | undefined;
  try {
    resolved = route(url, options);
  } catch (error) {
    if (error instanceof RefusedPath) {
      reply(response, error.status, error.message);

      return;
    }
    throw error;
  }
  const file = resolved === undefined ? undefined : await locate(resolved);
  if (file === undefined) {
    reply(response, NOT_FOUND, "not found");

    return;
  }
  response.writeHead(OK, {
    "content-type": contentTypeOf(file),
    "content-length": (await stat(file)).size,
  });
  if (method === "HEAD") {
    response.end();

    return;
  }
  await pipeline(createReadStream(file), response);
}

/**
 * Builds the server for the page and the `/gw/<port>`, `/anthropic`, `/platform-hello` and `/net` relays, and the `/agent/<port>` WebSocket relay to a sandbox agent, without listening: `startServer` starts it.
 * Every response, a 404 and a relayed reply included, carries the cross-origin isolation headers. Every other upgrade request is refused.
 * Throws when `options.host` is not a loopback address.
 */
export function createServer(options: Readonly<ServerOptions>): http.Server {
  assertLoopback(options.host);

  const server = http.createServer((request, response) => {
    for (const [name, value] of Object.entries(ISOLATION_HEADERS)) response.setHeader(name, value);
    handle(request, response, options).catch((error: unknown) => {
      if (response.headersSent) {
        response.destroy();

        return;
      }
      reply(response, SERVER_ERROR, error instanceof Error ? error.message : "server error");
    });
  });
  server.on("upgrade", handleUpgrade);

  return server;
}

/**
 * Creates the server and starts it listening on `options.host` and `options.port`, resolving once it is bound to the address it holds.
 * Rejects, before binding anything, when the host is not a loopback address.
 */
export async function startServer(options: Readonly<StartOptions>): Promise<RunningServer> {
  assertLoopback(options.host);
  const server = createServer(options);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("the server has no TCP address");
  }

  return { server, host: options.host, port: address.port };
}
