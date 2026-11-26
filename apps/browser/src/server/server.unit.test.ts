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
    anthropicUpstream: () => `http://127.0.0.1:${String(upstreamPort)}`,
    platformUpstream: () => `http://127.0.0.1:${String(upstreamPort)}`,
  });
  upstream = http.createServer((request, response) => {
    if (request.url === "/redirect") {
      response.writeHead(302, { location: "/elsewhere", "set-cookie": "session=upstream" });
      response.end();

      return;
    }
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

describe("the Anthropic relay", () => {
  it("relays to the named upstream with the isolation headers, and refuses the bare prefix", async () => {
    const relayed = await call({
      port: running.port,
      path: "/anthropic/v1/messages?beta=true",
    });
    expect(relayed.status).toBe(200);
    expect(relayed.body).toBe("upstream GET /v1/messages?beta=true");
    expectIsolated(relayed.headers);
    const refused = await call({ port: running.port, path: "/anthropic" });
    expect(refused.status).toBe(403);
    expectIsolated(refused.headers);
  });
});

describe("the sign-in service's connectivity relay", () => {
  it("asks the upstream for its one path, whatever the query, with the isolation headers", async () => {
    const relayed = await call({
      port: running.port,
      path: "/platform-hello?next=/v1/oauth/token",
    });
    expect(relayed.status).toBe(200);
    expect(relayed.body).toBe("upstream GET /v1/oauth/hello");
    expectIsolated(relayed.headers);
  });

  it("refuses any other method", async () => {
    const refused = await call({ port: running.port, path: "/platform-hello", method: "POST" });
    expect(refused.status).toBe(403);
    expectIsolated(refused.headers);
  });

  it("serves nothing below the path", async () => {
    const missing = await call({ port: running.port, path: "/platform-hello/v1/oauth/token" });
    expect(missing.status).toBe(404);
  });
});

describe("the Node http relay", () => {
  it("relays a loopback target from the page's own origin, with the isolation headers", async () => {
    const relayed = await call({
      port: running.port,
      path: `/net/http/127.0.0.1:${String(upstreamPort)}/v1/logs?x=1`,
      method: "POST",
      headers: { "sec-fetch-site": "same-origin" },
    });
    expect(relayed.status).toBe(200);
    expect(relayed.body).toBe("upstream POST /v1/logs?x=1");
    expectIsolated(relayed.headers);
  });

  it("carries a redirect's location in its own header and drops the upstream's cookies", async () => {
    const relayed = await call({
      port: running.port,
      path: `/net/http/127.0.0.1:${String(upstreamPort)}/redirect`,
    });
    expect(relayed.status).toBe(302);
    expect(relayed.headers.location).toBeUndefined();
    expect(relayed.headers["x-relayed-location"]).toBe("/elsewhere");
    expect(relayed.headers["set-cookie"]).toBeUndefined();
  });

  it.each([
    ["a host the configuration does not list", "/net/https/example.com/", {}],
    [
      "a request from another site",
      "/net/https/api.anthropic.com/",
      { "sec-fetch-site": "cross-site" },
    ],
    [
      "a request with another origin",
      "/net/https/api.anthropic.com/",
      { origin: "https://elsewhere.test" },
    ],
    ["a privileged loopback port", "/net/http/127.0.0.1:631/", {}],
    ["a scheme it does not carry", "/net/ftp/api.anthropic.com/", {}],
    ["a host with a user", "/net/https/user@api.anthropic.com/", {}],
    ["the bare prefix", "/net", {}],
  ])("refuses %s", async (_what, requestPath, headers) => {
    const refused = await call({ port: running.port, path: requestPath, headers });
    expect(refused.status).toBe(403);
    expect(refused.body).toContain("refused:");
    expectIsolated(refused.headers);
  });

  it("refuses the server's own port, so it never relays to itself", async () => {
    const refused = await call({
      port: running.port,
      path: `/net/http/127.0.0.1:${String(running.port)}/net/http/127.0.0.1:1/`,
    });
    expect(refused.status).toBe(403);
  });

  it("reaches a host only its configuration lists, or any host when it allows that", async () => {
    const toUpstream = (): string => `http://127.0.0.1:${String(upstreamPort)}`;
    const listing = await startServer({
      pageDir: "p",
      host: "127.0.0.1",
      port: 0,
      nodeHttp: { hosts: ["Intake.Example.test"], anyHost: false },
      nodeHttpUpstream: toUpstream,
    });
    const open = await startServer({
      pageDir: "p",
      host: "127.0.0.1",
      port: 0,
      nodeHttp: { hosts: [], anyHost: true },
      nodeHttpUpstream: toUpstream,
    });
    try {
      const listed = await call({
        port: listing.port,
        path: "/net/https/intake.example.test/api/v2/logs",
      });
      expect(listed.status).toBe(200);
      expect(listed.body).toBe("upstream GET /api/v2/logs");
      const other = await call({ port: listing.port, path: "/net/https/other.example.test/" });
      expect(other.status).toBe(403);
      const any = await call({ port: open.port, path: "/net/https/other.example.test/x" });
      expect(any.status).toBe(200);
      expect(any.body).toBe("upstream GET /x");
    } finally {
      await Promise.all([closeServer(listing.server), closeServer(open.server)]);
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
