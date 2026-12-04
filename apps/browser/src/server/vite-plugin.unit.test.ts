import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createViteServer, type ViteDevServer } from "vite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gatewayRelay } from "./vite-plugin.ts";

const ISOLATION = [
  "cross-origin-opener-policy",
  "cross-origin-embedder-policy",
  "cross-origin-resource-policy",
];

/** A gateway that answers one JSON body and streams two server-sent chunks on /stream. */
async function startGateway(): Promise<http.Server> {
  const server = http.createServer((request, response) => {
    if (request.url === "/stream") {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write("data: one\n\n");
      setTimeout(() => {
        response.end("data: two\n\n");
      }, 20);

      return;
    }
    response.writeHead(200, {
      "content-type": "application/json",
      "x-seen-url": request.url ?? "",
    });
    response.end(JSON.stringify({ ok: true }));
  });

  return new Promise((done) => {
    server.listen(0, "127.0.0.1", () => {
      done(server);
    });
  });
}

describe("gatewayRelay under vite dev", () => {
  let gateway: http.Server;
  let vite: ViteDevServer;
  let directory: string;
  let base: string;
  let gatewayPort: number;

  beforeEach(async () => {
    gateway = await startGateway();
    gatewayPort = (gateway.address() as AddressInfo).port;
    directory = await mkdtemp(join(tmpdir(), "relay-"));
    await writeFile(join(directory, "index.html"), "<!doctype html><title>t</title>");
    vite = await createViteServer({
      configFile: false,
      root: directory,
      logLevel: "silent",
      plugins: [gatewayRelay()],
      server: { host: "127.0.0.1", port: 0, strictPort: false },
    });
    await vite.listen();
    base = `http://127.0.0.1:${String((vite.httpServer?.address() as AddressInfo).port)}`;
  });

  afterEach(async () => {
    await vite.close();
    await new Promise<void>((done) => {
      gateway.close(() => {
        done();
      });
    });
    await rm(directory, { recursive: true, force: true });
  });

  it("puts the isolation and relay headers on the page", async () => {
    const response = await fetch(`${base}/`);
    for (const name of ISOLATION) expect(response.headers.get(name)).not.toBeNull();
    expect(response.headers.get("x-claude-relay")).toBe("1");
  });

  it("relays /gw/<port> to a loopback gateway with the isolation headers and the path intact", async () => {
    const response = await fetch(`${base}/gw/${String(gatewayPort)}/v1/messages?beta=true`);
    expect(response.status).toBe(200);
    expect(response.headers.get("x-seen-url")).toBe("/v1/messages?beta=true");
    for (const name of ISOLATION) expect(response.headers.get(name)).not.toBeNull();
    expect(await response.json()).toEqual({ ok: true });
  });

  it("streams a reply as the gateway sends it", async () => {
    const response = await fetch(`${base}/gw/${String(gatewayPort)}/stream`);
    const reader = response.body?.getReader();
    const first = await reader?.read();
    expect(new TextDecoder().decode(first?.value)).toContain("data: one");
    await reader?.cancel();
  });

  it("refuses a port outside 1024 to 65535 and a host-like path", async () => {
    expect((await fetch(`${base}/gw/80/x`)).status).toBe(403);
    expect((await fetch(`${base}/gw/65536/x`)).status).toBe(403);
    expect((await fetch(`${base}/gw/example.com/x`)).status).toBe(403);
  });

  it("answers 502 when nothing listens on an allowed port", async () => {
    const unused = await new Promise<number>((done) => {
      const probe = http.createServer();
      probe.listen(0, "127.0.0.1", () => {
        const { port } = probe.address() as AddressInfo;
        probe.close(() => {
          done(port);
        });
      });
    });
    expect((await fetch(`${base}/gw/${String(unused)}/x`)).status).toBe(502);
  });

  it("refuses an agent relay upgrade outside its guard, and relays one to a loopback port", async () => {
    const upgradeStatus = async (url: string): Promise<number> =>
      new Promise((resolve, reject) => {
        const outgoing = http.request(`${base}${url}`, {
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

    expect(await upgradeStatus("/agent/80")).toBe(403);
    // The gateway is a plain HTTP server, which answers the relayed handshake with its own reply.
    expect(await upgradeStatus(`/agent/${String(gatewayPort)}`)).toBe(200);
  });

  it("does not serve a build-time bundle: the page loads Claude Code at run time", async () => {
    const bundle = await fetch(`${base}/cli.browser.mjs`);
    expect(bundle.headers.get("content-type")).not.toContain("javascript");
    expect(await bundle.text()).not.toContain("export const bundle");
  });
});
