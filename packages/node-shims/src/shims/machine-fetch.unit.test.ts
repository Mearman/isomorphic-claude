import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { createNodeProvider } from "provider-node/node-provider.ts";
import { DEFAULT_ACCEPT_ENCODING, machineFetch, tlsOptionsOf } from "./machine-fetch.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** A loopback server of this process that answers with `handle` and records each request's method, address and headers. */
async function serve(
  handle: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<{
  origin: string;
  seen: { method: string; url: string; headers: IncomingMessage["headers"] }[];
}> {
  const seen: { method: string; url: string; headers: IncomingMessage["headers"] }[] = [];
  const server = createServer((request, response) => {
    seen.push({ method: request.method ?? "", url: request.url ?? "", headers: request.headers });
    handle(request, response);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  cleanups.push(() => {
    server.close();
  });
  const address = server.address();

  return {
    origin: `http://127.0.0.1:${String(typeof address === "object" && address !== null ? address.port : 0)}`,
    seen,
  };
}

/** The fetch a node provider with its network allowed carries out. */
function fetchOnMachine(): typeof fetch {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "machine-fetch-")));
  const provider = createNodeProvider({ root, allowNetwork: true });
  cleanups.push(() => {
    provider.endConnection();
    rmSync(root, { recursive: true, force: true });
  });

  return machineFetch(provider.async.net);
}

describe("a fetch the machine carries out", () => {
  it("asks for a compressed reply and decodes it, as Bun's fetch does, unless the request names its own encoding or turns decoding off", async () => {
    const { origin, seen } = await serve((_request, response) => {
      response.writeHead(200, { "content-encoding": "gzip" });
      response.end(gzipSync("decoded text"));
    });
    const machine = fetchOnMachine();
    const plain = await (await machine(`${origin}/a`)).text();
    const identity = await machine(`${origin}/b`, { headers: { "accept-encoding": "identity" } });
    await identity.arrayBuffer();
    const raw = new Uint8Array(
      await (await machine(`${origin}/c`, { decompress: false } as RequestInit)).arrayBuffer(),
    );

    expect(plain).toBe("decoded text");
    expect(seen.map((request) => request.headers["accept-encoding"])).toEqual([
      DEFAULT_ACCEPT_ENCODING,
      "identity",
      DEFAULT_ACCEPT_ENCODING,
    ]);
    expect([raw[0], raw[1]]).toEqual([0x1f, 0x8b]);
  });

  it("sends the method, headers and body, streams the reply and follows a redirect unless told not to", async () => {
    const { origin, seen } = await serve((request, response) => {
      if (request.url === "/moved") {
        response.writeHead(307, { location: "/target" });
        response.end();

        return;
      }
      let body = "";
      request.on("data", (chunk: Buffer) => {
        body += chunk.toString();
      });
      request.on("end", () => {
        response.writeHead(200, { "x-echo": request.headers["x-probe"] ?? "" });
        response.write("first ");
        setTimeout(() => {
          response.end(`${request.method ?? ""} ${body}`);
        }, 20);
      });
    });
    const machine = fetchOnMachine();
    const followed = await machine(`${origin}/moved`, {
      method: "POST",
      body: "payload",
      headers: { "x-probe": "on" },
    });
    const manual = await machine(`${origin}/moved`, { redirect: "manual" });

    expect([
      followed.status,
      followed.redirected,
      followed.url,
      followed.headers.get("x-echo"),
      await followed.text(),
    ]).toEqual([200, true, `${origin}/target`, "on", "first POST payload"]);
    expect([manual.status, manual.headers.get("location")]).toEqual([307, "/target"]);
    expect(seen.map((request) => `${request.method} ${request.url}`)).toEqual([
      "POST /moved",
      "POST /target",
      "GET /moved",
    ]);
  });

  it("goes through the proxy Bun's proxy option names, and fails as fetch does when nothing answers", async () => {
    const { origin, seen } = await serve((_request, response) => {
      response.end("proxied");
    });
    const machine = fetchOnMachine();
    const proxied = await machine("http://origin.invalid/path", { proxy: origin } as RequestInit);
    const closed = await serve((request) => {
      request.socket.destroy();
    });

    expect([await proxied.text(), seen[0]?.url]).toEqual(["proxied", "http://origin.invalid/path"]);
    await expect(machine(`${closed.origin}/`)).rejects.toThrow("fetch failed");
  });

  it("rejects with the abort reason when the request's signal aborts before the reply", async () => {
    const { origin } = await serve(() => {
      // Never answers.
    });
    const machine = fetchOnMachine();
    const controller = new AbortController();
    const pending = machine(`${origin}/`, { signal: controller.signal });
    controller.abort(new Error("stopped"));

    await expect(pending).rejects.toThrow("stopped");
  });

  it("carries Bun's TLS options as the contract's, PEM given as text or bytes", () => {
    expect(
      tlsOptionsOf({
        ca: ["one", new TextEncoder().encode("two")],
        cert: "cert",
        key: new TextEncoder().encode("key"),
        passphrase: "secret",
        rejectUnauthorized: false,
      }),
    ).toEqual({
      ca: ["one", "two"],
      cert: "cert",
      key: "key",
      passphrase: "secret",
      rejectUnauthorized: false,
    });
    expect(tlsOptionsOf(undefined)).toBeUndefined();
  });
});
