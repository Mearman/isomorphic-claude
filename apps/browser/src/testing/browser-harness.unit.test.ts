import http from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assertPrebuiltBundleUsed,
  defaultCacheRoots,
  resolveChromium,
  startHarness,
} from "./browser-harness.ts";
import type { Harness } from "./browser-harness.ts";
import { call } from "claude-runtime/testing/http-client.ts";

/** Whether something accepts connections on a loopback port. */
async function isListening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => {
      resolve(false);
    });
  });
}

let directory = "";
const started: Harness[] = [];

/** Starts a harness the test cleanup will close. */
async function start(...args: Parameters<typeof startHarness>): Promise<Harness> {
  const running = await startHarness(...args);
  started.push(running);

  return running;
}

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), "harness-"));
  writeFileSync(path.join(directory, "index.html"), "<p>page</p>");
});

afterEach(async () => {
  await Promise.all(started.splice(0).map(async (running) => running.close()));
  rmSync(directory, { recursive: true, force: true });
});

describe("assertPrebuiltBundleUsed", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /** A page whose body shows `text`. */
  const showing = (text: string) => ({ innerText: async () => Promise.resolve(text) });

  it("fails when a bundle was seeded and the page built Claude Code itself", async () => {
    vi.stubEnv("E2E_PREBUILT_BUNDLE", "1");

    await expect(assertPrebuiltBundleUsed(showing("running Claude Code 4.5.6"))).rejects.toThrow(
      "the page did not take the prebuilt bundle from its cache",
    );
  });

  it("passes when the page took the seeded bundle from its cache", async () => {
    vi.stubEnv("E2E_PREBUILT_BUNDLE", "1");

    await expect(
      assertPrebuiltBundleUsed(showing("running Claude Code 4.5.6 (from cache)")),
    ).resolves.toBeUndefined();
  });

  it("does nothing when no bundle was seeded", async () => {
    vi.stubEnv("E2E_PREBUILT_BUNDLE", "");

    await expect(
      assertPrebuiltBundleUsed(showing("running Claude Code 4.5.6")),
    ).resolves.toBeUndefined();
  });
});

describe("startHarness", () => {
  it("starts the server and each mock on its own free port and serves the page", async () => {
    const harness = await start({
      mock: ["text", { script: "tools", delayFirstReplyMs: 1 }],
      pageDir: directory,
    });
    const ports = [harness.port, ...harness.mockPorts];

    expect(harness.mocks).toHaveLength(2);
    expect(new Set(ports).size).toBe(ports.length);
    expect(ports.every((port) => port > 0)).toBe(true);
    expect(harness.pageUrl).toBe(`http://127.0.0.1:${String(harness.port)}/`);
    const answer = await call({ port: harness.port, path: "/" });
    expect(answer.status).toBe(200);
    expect(answer.body).toBe("<p>page</p>");
    expect(answer.headers["cross-origin-opener-policy"]).toBe("same-origin");
  });

  it("defaults to one text mock and accepts a bare script", async () => {
    const plain = await start({ pageDir: directory });
    const bare = await start({ mock: "tools", pageDir: directory });

    expect(plain.mockPorts).toHaveLength(1);
    expect(bare.mockPorts).toHaveLength(1);
  });

  it("frees every port it took when it closes, and closing twice is harmless", async () => {
    const harness = await start({
      mock: ["text", "tools"],
      pageDir: directory,
    });
    const ports = [harness.port, ...harness.mockPorts];
    expect(await Promise.all(ports.map(isListening))).toEqual([true, true, true]);

    await harness.close();
    await harness.close();

    expect(await Promise.all(ports.map(isListening))).toEqual([false, false, false]);
  });

  it("answers an extra route itself, with the isolation headers, and leaves the rest to the server", async () => {
    const harness = await start({
      pageDir: directory,
      extraRoutes: {
        "/ping": (_request, response) => {
          response.end("pong");
        },
      },
    });

    const route = await call({ port: harness.port, path: "/ping?x=1" });
    expect(route.body).toBe("pong");
    expect(route.headers["cross-origin-embedder-policy"]).toBe("require-corp");
    expect((await call({ port: harness.port, path: "/" })).body).toBe("<p>page</p>");
    expect((await call({ port: harness.port, path: "/missing" })).status).toBe(404);
  });

  it("hands upgrade requests to the server, which refuses one outside its agent relay", async () => {
    const harness = await start({ pageDir: directory, extraRoutes: { "/ping": () => undefined } });
    const status = await new Promise<number>((resolve, reject) => {
      const outgoing = http.request({
        host: "127.0.0.1",
        port: harness.port,
        path: "/agent/80",
        headers: {
          connection: "Upgrade",
          upgrade: "websocket",
          "sec-websocket-version": "13",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        },
      });
      outgoing.on("response", (incoming) => {
        incoming.resume();
        resolve(incoming.statusCode ?? 0);
      });
      outgoing.on("error", reject);
      outgoing.end();
    });

    expect(status).toBe(403);
  });
});

/** Writes an empty file, making its directories. */
function touch(...segments: readonly string[]): string {
  const file = path.join(directory, ...segments);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "");

  return file;
}

describe("resolveChromium", () => {
  it("prefers the file CHROME names and rejects one that is missing", () => {
    const file = touch("custom-chrome");

    expect(resolveChromium({ env: { CHROME: file }, cacheRoots: [] })).toBe(file);
    expect(() =>
      resolveChromium({ env: { CHROME: path.join(directory, "nope") }, cacheRoots: [] }),
    ).toThrow("CHROME is set to");
  });

  it("finds the newest headless shell in a cache, whatever the platform directory is called", () => {
    touch(
      "cache",
      "chromium_headless_shell-999",
      "chrome-headless-shell-mac-arm64",
      "chrome-headless-shell",
    );
    const newest = touch(
      "cache",
      "chromium_headless_shell-1255",
      "chrome-headless-shell-linux64",
      "chrome-headless-shell",
    );
    touch("cache", "chromium-2000", "chrome-linux", "chrome");

    expect(resolveChromium({ env: {}, cacheRoots: [path.join(directory, "cache")] })).toBe(newest);
  });

  it("searches the cache roots in order and skips one that does not exist", () => {
    const found = touch(
      "second",
      "chromium_headless_shell-1",
      "chrome-headless-shell-x",
      "chrome-headless-shell",
    );

    expect(
      resolveChromium({
        env: {},
        cacheRoots: [path.join(directory, "absent"), path.join(directory, "second")],
      }),
    ).toBe(found);
  });

  it("says where it looked when there is none", () => {
    const roots = [path.join(directory, "empty")];

    expect(() => resolveChromium({ env: {}, cacheRoots: roots })).toThrow(
      /no Chromium found: set CHROME.*empty/u,
    );
  });

  it("looks in the macOS and the Linux Playwright caches of a home directory", () => {
    expect(defaultCacheRoots("/home/a")).toEqual([
      "/home/a/Library/Caches/ms-playwright",
      "/home/a/.cache/ms-playwright",
    ]);
  });
});
