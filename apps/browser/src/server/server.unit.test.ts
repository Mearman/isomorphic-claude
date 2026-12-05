import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call, closeServer, listenOnFreePort } from "claude-runtime/testing/http-client.ts";
import { ISOLATION_HEADERS } from "./isolation.ts";
import { contentTypeOf, createServer, isLoopbackHost, startServer } from "./server.ts";
import type { RunningServer } from "./server.ts";

let workspace = "";
let running: RunningServer;
let upstream: http.Server;
let upstreamPort = 0;

/** The isolation headers every response must carry. */
function expectIsolated(headers: http.IncomingHttpHeaders): void {
  for (const [name, value] of Object.entries(ISOLATION_HEADERS)) {
    expect(headers[name]).toBe(value);
  }
}

beforeAll(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "bcc-server-"));
  const pageDir = path.join(workspace, "page");
  await mkdir(path.join(pageDir, "assets"), { recursive: true });
  await writeFile(path.join(pageDir, "index.html"), "<h1>page</h1>");
  await writeFile(path.join(pageDir, "runner.html"), "<h1>runner</h1>");
  await writeFile(path.join(pageDir, "app-version.json"), '{"version":"v1.0.0"}');
  await writeFile(
    path.join(pageDir, "coi-serviceworker.js"),
    "self.addEventListener('fetch',()=>{});",
  );
  await writeFile(path.join(pageDir, "shim-prelude.js"), "export const ready = true;");
  await writeFile(path.join(pageDir, "assets", "app-abc123.js"), "export {};");
  await writeFile(path.join(pageDir, "assets", "style-abc123.css"), "a{}");
  await writeFile(path.join(pageDir, "assets", "engine.wasm"), "wasm");
  await writeFile(path.join(pageDir, "assets", "blob.bin"), "bin");
  await writeFile(path.join(pageDir, "private.txt"), "not served");
  await writeFile(path.join(workspace, "outside.txt"), "outside");
  await writeFile(path.join(workspace, "page-secret.txt"), "sibling with the same prefix");
  await symlink(path.join(workspace, "outside.txt"), path.join(pageDir, "assets", "link.txt"));
  running = await startServer({
    pageDir,
    host: "127.0.0.1",
    port: 0,
    relay: { hosts: ["listed.example"], anyHost: false },
    relayUpstream: () => `http://127.0.0.1:${String(upstreamPort)}`,
  });
  upstream = http.createServer((request, response) => {
    response.writeHead(200, {
      "content-type": "text/plain",
      "cross-origin-resource-policy": "cross-origin",
    });
    response.end(`upstream ${request.method ?? ""} ${request.url ?? ""}`);
  });
  upstreamPort = await listenOnFreePort(upstream);
});

afterAll(async () => {
  await Promise.all([closeServer(running.server), closeServer(upstream)]);
  await rm(workspace, { recursive: true, force: true });
});

describe("static files", () => {
  const cases: readonly [string, string, string][] = [
    ["/", "text/html; charset=utf-8", "<h1>page</h1>"],
    ["/?x=1", "text/html; charset=utf-8", "<h1>page</h1>"],
    ["/runner.html", "text/html; charset=utf-8", "<h1>runner</h1>"],
    ["/app-version.json", "application/json; charset=utf-8", '{"version":"v1.0.0"}'],
    [
      "/coi-serviceworker.js",
      "text/javascript; charset=utf-8",
      "self.addEventListener('fetch',()=>{});",
    ],
    ["/shim-prelude.js", "text/javascript; charset=utf-8", "export const ready = true;"],
    ["/assets/app-abc123.js", "text/javascript; charset=utf-8", "export {};"],
    ["/assets/style-abc123.css", "text/css; charset=utf-8", "a{}"],
    ["/assets/engine.wasm", "application/wasm", "wasm"],
    ["/assets/blob.bin", "application/octet-stream", "bin"],
  ];

  it.each(cases)(
    "serves %s with its content type and the isolation headers",
    async (url, type, body) => {
      const answer = await call({ port: running.port, path: url });
      expect(answer.status).toBe(200);
      expect(answer.headers["content-type"]).toBe(type);
      expect(answer.body).toBe(body);
      expectIsolated(answer.headers);
    },
  );

  it.each(["/cli.browser.mjs", "/assets.json", "/version.json"])(
    "does not serve %s: the page loads Claude Code at run time",
    async (url) => {
      const answer = await call({ port: running.port, path: url });
      expect(answer.status).toBe(404);
    },
  );

  it("answers HEAD with headers and no body", async () => {
    const answer = await call({ port: running.port, path: "/", method: "HEAD" });
    expect(answer.status).toBe(200);
    expect(answer.headers["content-length"]).toBe("13");
    expect(answer.headers["x-claude-relay"]).toBe("1");
    expect(answer.body).toBe("");
    expectIsolated(answer.headers);
  });

  it("refuses other methods with 405 and the isolation headers", async () => {
    const answer = await call({ port: running.port, path: "/", method: "POST", body: "x" });
    expect(answer.status).toBe(405);
    expectIsolated(answer.headers);
  });

  it("answers 404 with the isolation headers for everything else", async () => {
    const urls = [
      "/nope",
      "/private.txt",
      "/assets",
      "/assets/",
      "/assets/missing.js",
      "/index.html",
      "/gwx",
    ];
    const answers = await Promise.all(
      urls.map(async (url) => call({ port: running.port, path: url })),
    );
    for (const answer of answers) {
      expect(answer.status).toBe(404);
      expectIsolated(answer.headers);
    }
  });
});

describe("path traversal", () => {
  const attempts = [
    "/assets/../private.txt",
    "/assets/%2e%2e/private.txt",
    "/assets/%2E%2E/%2E%2E/outside.txt",
    "/assets/..%2fprivate.txt",
    "/assets/..%2f..%2fpage-secret.txt",
    "/assets/..%5cprivate.txt",
    "/assets/./app-abc123.js",
    "/assets/a%00b",
    "/../outside.txt",
    "/assets/%2e%2e%2f%2e%2e%2foutside.txt",
  ];

  it.each(attempts)("refuses %s with the isolation headers and never leaks a file", async (url) => {
    const answer = await call({ port: running.port, path: url });
    expect(answer.status).toBe(403);
    expect(answer.body).not.toContain("outside");
    expect(answer.body).not.toContain("not served");
    expect(answer.body).not.toContain("sibling");
    expectIsolated(answer.headers);
  });

  it("answers 400 for a malformed escape", async () => {
    const answer = await call({ port: running.port, path: "/assets/%zz" });
    expect(answer.status).toBe(400);
    expectIsolated(answer.headers);
  });

  it("does not follow a link that leaves the page directory", async () => {
    const answer = await call({ port: running.port, path: "/assets/link.txt" });
    expect(answer.status).toBe(404);
    expect(answer.body).not.toContain("outside");
  });
});

describe("the gateway relay", () => {
  it("carries the isolation headers on a relayed reply and on a refusal", async () => {
    const relayed = await call({
      port: running.port,
      path: `/gw/${String(upstreamPort)}/v1/x?y=1`,
    });
    expect(relayed.status).toBe(200);
    expect(relayed.body).toBe("upstream GET /v1/x?y=1");
    expectIsolated(relayed.headers);
    const refused = await call({ port: running.port, path: "/gw/80/v1/x" });
    expect(refused.status).toBe(403);
    expectIsolated(refused.headers);
  });
});

describe("the sandbox agent relay", () => {
  /** The status the server answers an upgrade request to `url` with. */
  const upgradeStatus = async (url: string): Promise<number> =>
    new Promise((resolve, reject) => {
      const outgoing = http.request({
        host: "127.0.0.1",
        port: running.port,
        path: url,
        headers: {
          connection: "Upgrade",
          upgrade: "websocket",
          "sec-websocket-version": "13",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        },
      });
      outgoing.on("upgrade", (incoming, socket) => {
        socket.destroy();
        resolve(incoming.statusCode ?? 0);
      });
      outgoing.on("response", (incoming) => {
        incoming.resume();
        resolve(incoming.statusCode ?? 0);
      });
      outgoing.on("error", reject);
      outgoing.end();
    });

  it("handles upgrade requests: one outside the relay's guard is refused, one to a loopback port is relayed", async () => {
    expect(await upgradeStatus("/agent/80")).toBe(403);
    expect(await upgradeStatus("/runner.html")).toBe(403);
    // The upstream is a plain HTTP server, which answers the relayed handshake with its own reply.
    expect(await upgradeStatus(`/agent/${String(upstreamPort)}`)).toBe(200);
  });
});

describe("the host relay", () => {
  it("relays an Anthropic host and a host the server's settings list, with the isolation headers", async () => {
    const relayed = await Promise.all(
      ["api.anthropic.com", "platform.claude.com", "listed.example"].map(async (host) =>
        call({ port: running.port, path: `/relay/https/${host}/v1/x?beta=true` }),
      ),
    );
    for (const reply of relayed) {
      expect(reply.status).toBe(200);
      expect(reply.body).toBe("upstream GET /v1/x?beta=true");
      expectIsolated(reply.headers);
    }
  });

  it("refuses any other host and the bare prefix with 403 and the isolation headers", async () => {
    const refused = await Promise.all(
      ["/relay/https/example.com/", "/relay"].map(async (url) =>
        call({ port: running.port, path: url }),
      ),
    );
    for (const reply of refused) {
      expect(reply.status).toBe(403);
      expectIsolated(reply.headers);
    }
  });
});

describe("host guard", () => {
  it.each(["127.0.0.1", "127.1.2.3", "::1"])("accepts the loopback address %s", (host) => {
    expect(isLoopbackHost(host)).toBe(true);
  });

  it.each([
    "0.0.0.0",
    "::",
    "192.168.1.5",
    "10.0.0.1",
    "localhost",
    "example.com",
    "",
    "128.0.0.1",
  ])("rejects %j", async (host) => {
    expect(isLoopbackHost(host)).toBe(false);
    await expect(startServer({ pageDir: "p", host, port: 0 })).rejects.toThrow(
      "only a loopback address is allowed",
    );
    expect(() => createServer({ pageDir: "p", host })).toThrow(
      "only a loopback address is allowed",
    );
  });

  it("does not listen until it is started", () => {
    const server = createServer({ pageDir: "p", host: "127.0.0.1" });
    expect(server.listening).toBe(false);
  });
});

describe("contentTypeOf", () => {
  it("is case-insensitive and defaults to binary", () => {
    expect(contentTypeOf("A.HTML")).toBe("text/html; charset=utf-8");
    expect(contentTypeOf("a.unknown")).toBe("application/octet-stream");
  });
});
