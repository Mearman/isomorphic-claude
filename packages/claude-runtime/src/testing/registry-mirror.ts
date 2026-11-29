/**
 * A registry in front of another one, for tests that must download a real Claude Code: documents pass through with their tarball addresses pointed at the mirror, and each tarball is fetched from upstream once and kept as a file, so a directory a CI job caches by version saves every later run the download. Only tarballs are kept: what the page builds from them is never written here.
 */
import {
  createReadStream,
  existsSync,
  mkdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { closeServer, listenOnFreePort } from "./http-client.ts";

/** Options of `startRegistryMirror`. */
export interface RegistryMirrorOptions {
  /** The registry to mirror, without a trailing slash. */
  readonly upstream: string;
  /** The directory the tarballs are kept in; created when it does not exist. */
  readonly cacheDir: string;
  /** How long one attempt to read a registry document may take, in milliseconds. Defaults to 30 seconds. */
  readonly documentTimeoutMs?: number;
  /** How long one attempt to download a tarball, body included, may take, in milliseconds. Defaults to 5 minutes. */
  readonly tarballTimeoutMs?: number;
  /** How long to wait before the second attempt after a failed first, in milliseconds; each later wait is twice the one before. Defaults to one second. */
  readonly retryDelayMs?: number;
}

/** A running mirror. */
export interface RegistryMirror {
  /** The base URL to pass as `registry`. */
  readonly url: string;
  /** Stops the mirror. */
  readonly close: () => Promise<void>;
}

const LOOPBACK = "127.0.0.1";
const OK = 200;
const BAD_REQUEST = 400;
const BAD_GATEWAY = 502;
const NO_CONTENT = 204;
const SERVER_ERROR = 500;
/** How many times upstream is asked for the same thing before its answer is passed on: a registry that answers 5xx, drops the connection or goes quiet is usually fine a little later, and the wait doubles after each failed attempt so a blip of some seconds is waited out. */
const ATTEMPTS = 6;
const DEFAULT_DOCUMENT_TIMEOUT_MS = 30_000;
const DEFAULT_TARBALL_TIMEOUT_MS = 300_000;
const DEFAULT_RETRY_DELAY_MS = 1000;
/** The path of a tarball: an optionally scoped package, `/-/` and a file name that cannot name a directory. */
const TARBALL_PATH = /^\/(?:@[\w.-]+\/)?[\w.-]+\/-\/([\w.+-]+\.tgz)$/;

/** Headers that let the page read the answers whatever its origin and cross-origin isolation. */
const OPEN_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, HEAD, OPTIONS",
  "access-control-allow-headers": "*",
  "cross-origin-resource-policy": "cross-origin",
};

/** What one request to upstream waits for and how it is retried. */
interface Patience {
  readonly timeoutMs: number;
  readonly retryDelayMs: number;
}

/** One request to upstream, and what is left of its attempts. */
interface Request<T> {
  readonly url: string;
  readonly patience: Patience;
  readonly read: (response: Response) => Promise<T>;
  readonly attemptsLeft: number;
}

/** Waits `ms` milliseconds. */
async function pause(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Asks upstream for a URL, again when an attempt fails: a network error, a timeout or a 5xx answer.
 * @param request - What to fetch, how long one attempt may take, how to read its answer inside that time, and the attempts left.
 * @returns What `read` returned for the first attempt that did not fail, or for the last attempt, whatever it answered.
 * @throws The error of the last attempt when every attempt failed without an answer.
 */
async function fromUpstream<T extends { readonly status: number }>(
  request: Readonly<Request<T>>,
): Promise<T> {
  const { url, patience, read, attemptsLeft } = request;
  const retry = async (): Promise<T> => {
    await pause(patience.retryDelayMs * 2 ** (ATTEMPTS - attemptsLeft));

    return fromUpstream({ ...request, attemptsLeft: attemptsLeft - 1 });
  };
  try {
    const result = await read(
      await fetch(url, { signal: AbortSignal.timeout(patience.timeoutMs) }),
    );

    return result.status < SERVER_ERROR || attemptsLeft <= 1 ? result : await retry();
  } catch (error) {
    if (attemptsLeft <= 1) throw error;

    return retry();
  }
}

/** Answers with a plain-text refusal. */
function refuse(response: ServerResponse, status: number, message: string): void {
  response.writeHead(status, { ...OPEN_HEADERS, "content-type": "text/plain; charset=utf-8" });
  response.end(message);
}

/** Streams a cached tarball. */
async function sendFile(file: string, response: ServerResponse): Promise<void> {
  response.writeHead(OK, {
    ...OPEN_HEADERS,
    "content-type": "application/octet-stream",
    "content-length": statSync(file).size,
  });
  await pipeline(createReadStream(file), response);
}

/**
 * Starts a mirror of a registry on a loopback port.
 * @param options - The registry to mirror and where its tarballs are kept.
 * @returns The running mirror. A document is read from upstream for each request, and each read is tried up to six times, waiting twice as long after each failure, when upstream fails or goes quiet; a tarball only when its file is not in the cache directory, and a tarball upstream does not give is not kept.
 */
export async function startRegistryMirror(options: RegistryMirrorOptions): Promise<RegistryMirror> {
  mkdirSync(options.cacheDir, { recursive: true });
  let baseUrl = "";
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const documentPatience = {
    timeoutMs: options.documentTimeoutMs ?? DEFAULT_DOCUMENT_TIMEOUT_MS,
    retryDelayMs,
  };
  const tarballPatience = {
    timeoutMs: options.tarballTimeoutMs ?? DEFAULT_TARBALL_TIMEOUT_MS,
    retryDelayMs,
  };

  const tarball = async (
    name: string,
    upstreamUrl: string,
    response: ServerResponse,
  ): Promise<void> => {
    const file = path.join(options.cacheDir, name);
    if (!existsSync(file)) {
      const fetched = await fromUpstream({
        url: upstreamUrl,
        patience: tarballPatience,
        attemptsLeft: ATTEMPTS,
        read: async (answer) => ({
          status: answer.status,
          bytes: answer.ok ? new Uint8Array(await answer.arrayBuffer()) : undefined,
        }),
      });
      if (fetched.bytes === undefined) {
        refuse(response, fetched.status, `upstream answered ${String(fetched.status)}`);

        return;
      }
      const partial = `${file}.${String(process.pid)}.partial`;
      writeFileSync(partial, fetched.bytes);
      renameSync(partial, file);
    }
    await sendFile(file, response);
  };

  const document = async (upstreamUrl: string, response: ServerResponse): Promise<void> => {
    const fetched = await fromUpstream({
      url: upstreamUrl,
      patience: documentPatience,
      attemptsLeft: ATTEMPTS,
      read: async (answer) => ({
        status: answer.status,
        text: await answer.text(),
      }),
    });
    response.writeHead(fetched.status, { ...OPEN_HEADERS, "content-type": "application/json" });
    response.end(fetched.text.replaceAll(options.upstream, baseUrl));
  };

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (request.method === "OPTIONS") {
      response.writeHead(NO_CONTENT, OPEN_HEADERS);
      response.end();

      return;
    }
    const url = request.url ?? "/";
    const requested = decodeURIComponent(url.split("?", 1)[0] ?? "/");
    const upstreamUrl = `${options.upstream}${requested}`;
    if (requested.includes("/-/")) {
      const name = TARBALL_PATH.exec(requested)?.[1];
      if (name === undefined) refuse(response, BAD_REQUEST, "not a tarball path");
      else await tarball(name, upstreamUrl, response);

      return;
    }
    await document(upstreamUrl, response);
  };

  const server = http.createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      if (!response.headersSent) {
        refuse(response, BAD_GATEWAY, error instanceof Error ? error.message : String(error));
      } else {
        response.destroy();
      }
    });
  });
  const port = await listenOnFreePort(server);
  baseUrl = `http://${LOOPBACK}:${String(port)}`;

  return { url: baseUrl, close: async () => closeServer(server) };
}
