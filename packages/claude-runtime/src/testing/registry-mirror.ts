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
/** The path of a tarball: an optionally scoped package, `/-/` and a file name that cannot name a directory. */
const TARBALL_PATH = /^\/(?:@[\w.-]+\/)?[\w.-]+\/-\/([\w.+-]+\.tgz)$/;

/** Headers that let the page read the answers whatever its origin and cross-origin isolation. */
const OPEN_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, HEAD, OPTIONS",
  "access-control-allow-headers": "*",
  "cross-origin-resource-policy": "cross-origin",
};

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
 * @returns The running mirror. A document is read from upstream for each request; a tarball only when its file is not in the cache directory, and a tarball upstream does not give is not kept.
 */
export async function startRegistryMirror(options: RegistryMirrorOptions): Promise<RegistryMirror> {
  mkdirSync(options.cacheDir, { recursive: true });
  let baseUrl = "";

  const tarball = async (
    name: string,
    upstreamUrl: string,
    response: ServerResponse,
  ): Promise<void> => {
    const file = path.join(options.cacheDir, name);
    if (!existsSync(file)) {
      const fetched = await fetch(upstreamUrl);
      if (!fetched.ok) {
        refuse(response, fetched.status, `upstream answered ${String(fetched.status)}`);

        return;
      }
      const partial = `${file}.${String(process.pid)}.partial`;
      writeFileSync(partial, new Uint8Array(await fetched.arrayBuffer()));
      renameSync(partial, file);
    }
    await sendFile(file, response);
  };

  const document = async (upstreamUrl: string, response: ServerResponse): Promise<void> => {
    const fetched = await fetch(upstreamUrl);
    const text = (await fetched.text()).replaceAll(options.upstream, baseUrl);
    response.writeHead(fetched.status, { ...OPEN_HEADERS, "content-type": "application/json" });
    response.end(text);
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
