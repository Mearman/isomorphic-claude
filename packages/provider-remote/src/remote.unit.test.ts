import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { toAsync } from "providers-contract/adapt.ts";
import { runConformance } from "providers-contract/conformance.ts";
import type { ConformanceTarget } from "providers-contract/conformance.ts";
import { isProviderError } from "providers-contract/errors.ts";
import { pollUntil } from "providers-contract/polling.ts";
import { createMemoryProvider } from "provider-memory/memory-provider.ts";
import { createNodeProvider } from "provider-node/node-provider.ts";
import { createRemoteProvider } from "./client.ts";
import { serve } from "./server.ts";
import type { RunningServer } from "./server.ts";
import { startNodeSyncRemote } from "./node-sync.ts";
import { serveInThread } from "./testing/serve-in-thread.ts";
import type { ThreadServer } from "./testing/serve-in-thread.ts";
import { connectStream, serveStream } from "./stream-transport.ts";
import { connect } from "./websocket-transport.ts";
import { createSyncRemote, type SyncRemote } from "./bridge.ts";
import type { Transport } from "./transport.ts";

const TOKEN = "correct horse battery staple";
const PROBE_INTERVAL_TICKS = 20;
const cleanups: (() => Promise<void> | void)[] = [];
const suiteCleanups: (() => Promise<void> | void)[] = [];

/** Runs `callbacks` sequentially in LIFO order so dependents tear down before the resources they use. */
async function drainCleanups(callbacks: readonly (() => Promise<void> | void)[]): Promise<void> {
  await callbacks.reduce<Promise<void>>(async (previous, cleanup) => {
    await previous;
    await cleanup();
  }, Promise.resolve());
}

afterEach(async () => {
  await drainCleanups(cleanups.splice(0).reverse());
});

afterAll(async () => {
  await drainCleanups(suiteCleanups.splice(0).reverse());
});

/** A memory provider served over a WebSocket in this thread, and an async client of it. */
async function serveAndConnect(): Promise<
  ConformanceTarget & { server: RunningServer; transport: Transport }
> {
  const memory = createMemoryProvider();
  memory.fs.mkdir({ path: "/conformance", recursive: true });
  const server = await serve({ provider: memory.async, token: TOKEN, port: 0 });
  cleanups.push(async () => {
    await server.close();
  });
  const transport = await connect(`ws://127.0.0.1:${String(server.port)}`, { token: TOKEN });
  cleanups.push(() => {
    transport.close();
  });

  return { provider: createRemoteProvider(transport), root: "/conformance", server, transport };
}

runConformance("the remote provider over a WebSocket", serveAndConnect);

/** A real directory removed afterwards. */
function temporaryRoot(): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "remote-node-")));
  cleanups.push(() => {
    rmSync(root, { recursive: true, force: true });
  });

  return root;
}

/** A node provider over a directory of its own, with programs allowed, whose processes end with it. */
function nodeProvider(): { provider: ReturnType<typeof createNodeProvider>; root: string } {
  const root = temporaryRoot();
  const provider = createNodeProvider({ root, allowExec: true, allowNetwork: true });
  cleanups.push(() => {
    provider.endConnection();
  });

  return { provider, root };
}

runConformance("the remote provider over a WebSocket to a node provider", async () => {
  const { provider, root } = nodeProvider();
  const server = await serve({
    provider: provider.async,
    token: TOKEN,
    port: 0,
    onClientClose: provider.endConnection,
  });
  cleanups.push(async () => {
    await server.close();
  });
  const transport = await connect(`ws://127.0.0.1:${String(server.port)}`, { token: TOKEN });
  cleanups.push(() => {
    transport.close();
  });

  return { provider: createRemoteProvider(transport), root };
});

/** A transport to `provider` over a pair of connected streams, the way a process's input and output, or an ssh session, would carry it. */
function duplexTo(provider: Parameters<typeof serveStream>[0], onClientClose?: () => void) {
  const toServer = new PassThrough();
  const toClient = new PassThrough();
  serveStream(provider, toServer, toClient, onClientClose === undefined ? {} : { onClientClose });
  cleanups.push(() => {
    toServer.end();
    toClient.end();
  });

  return connectStream(toClient, toServer);
}

runConformance("the remote provider over a duplex stream to a memory provider", () => {
  const memory = createMemoryProvider();
  memory.fs.mkdir({ path: "/conformance", recursive: true });

  return { provider: createRemoteProvider(duplexTo(memory.async)), root: "/conformance" };
});

runConformance("the remote provider over a duplex stream to a node provider", () => {
  const { provider, root } = nodeProvider();

  return { provider: createRemoteProvider(duplexTo(provider.async, provider.endConnection)), root };
});

/** A provider served from its own thread, and the sync remote that blocks on it. */
async function serveInThreadAndBlock({
  backend = "memory",
  register = (cleanup: () => Promise<void>) => {
    cleanups.push(cleanup);
  },
}: Readonly<{
  backend?: "memory" | "node";
  register?: (cleanup: () => Promise<void>) => void;
}> = {}): Promise<{ thread: ThreadServer; remote: SyncRemote }> {
  const thread = await serveInThread(TOKEN, backend);
  register(async () => {
    await thread.stop();
  });
  const remote = await startNodeSyncRemote({
    url: `ws://127.0.0.1:${String(thread.port)}`,
    token: TOKEN,
  });
  register(async () => {
    await remote.close();
  });

  return { thread, remote };
}

/** Keeps one server/bridge worker pair alive for the suite while resetting the underlying provider to a fresh instance before each test. */
function blockingBridgePool(backend: "memory" | "node"): {
  target: () => Promise<ConformanceTarget>;
  sync: () => Promise<{ remote: SyncRemote; root: string }>;
} {
  let pairPromise: Promise<{ thread: ThreadServer; remote: SyncRemote }> | undefined;
  let initialized = false;
  let turn: Promise<void> = Promise.resolve();

  const acquire = async (): Promise<{ remote: SyncRemote; root: string }> => {
    const previous = turn;
    let release: () => void = () => undefined;
    turn = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      pairPromise ??= serveInThreadAndBlock({
        backend,
        register: (cleanup) => {
          suiteCleanups.push(cleanup);
        },
      }).catch((error: unknown) => {
        pairPromise = undefined;
        throw error;
      });
      const pair = await pairPromise;
      const shouldReset = initialized;
      initialized = true;
      const root = shouldReset ? await pair.thread.reset() : pair.thread.root;

      return { remote: pair.remote, root };
    } finally {
      release();
    }
  };

  return {
    sync: acquire,
    target: async () => {
      const { remote, root } = await acquire();

      return {
        provider: {
          fs: toAsync<"fs">(remote.provider.fs),
          exec: toAsync<"exec">(remote.provider.exec),
          process: toAsync<"process">(remote.provider.process),
          net: toAsync<"net">(remote.provider.net),
        },
        root,
      };
    },
  };
}

const memoryBridge = blockingBridgePool("memory");

runConformance("the remote provider through the blocking bridge", memoryBridge.target);

runConformance(
  "the remote provider through the blocking bridge to a node provider",
  blockingBridgePool("node").target,
);

describe("a remote watch", () => {
  it("watch reports a change another connection made", async () => {
    const { provider, root } = nodeProvider();
    const remote = createRemoteProvider(duplexTo(provider.async, provider.endConnection));
    const file = `${root}/watched.txt`;
    writeFileSync(file, "one");
    const { id } = await remote.fs.watch({ path: file, recursive: false });
    // The change is made on the machine the provider serves, by something other than this client.
    let tick = 0;
    const seen = await pollUntil(
      async () => {
        if (tick % PROBE_INTERVAL_TICKS === 0) {
          writeFileSync(file, `two-${String(tick)}`);
        }
        tick += 1;

        return remote.fs.changes({ id, cursor: 0 });
      },
      (result) => result.changes.length > 0,
    );

    expect(seen.changes[0]).toMatchObject({ path: file });
    await remote.fs.unwatch({ id });
  });
});

describe("the blocking bridge", () => {
  it("carries a payload larger than one chunk in both directions", async () => {
    const { remote, root } = await memoryBridge.sync();
    const big = Uint8Array.from({ length: 3 * 1024 * 1024 + 17 }, (_unused, index) => index % 251);

    remote.provider.fs.writeFile({ path: `${root}/big.bin`, data: big, flag: "w" });
    const back = remote.provider.fs.readFile({ path: `${root}/big.bin` });

    expect(back.length).toBe(big.length);
    expect(back.every((byte, index) => byte === big[index])).toBe(true);
  });

  it("reports the server's error to the blocked caller as the same ProviderError", async () => {
    const { remote, root } = await memoryBridge.sync();
    let caught: unknown;
    try {
      remote.provider.fs.readFile({ path: `${root}/absent` });
    } catch (error) {
      caught = error;
    }

    expect(isProviderError(caught) && caught.data).toMatchObject({
      code: "ENOENT",
      path: `${root}/absent`,
    });
  });

  it("gives up with EIO when the answer does not come in time", () => {
    const remote = createSyncRemote({
      worker: { postMessage: () => undefined, terminate: () => undefined },
      timeoutMs: 10,
    });
    cleanups.push(async () => {
      await remote.close();
    });
    let caught: unknown;
    try {
      remote.provider.fs.stat({ path: "/conformance", follow: true });
    } catch (error) {
      caught = error;
    }

    expect(isProviderError(caught) && caught.data).toMatchObject({
      code: "EIO",
      syscall: "bridge fs.stat",
    });
  });
});

describe("the WebSocket server", () => {
  it("refuses a wrong token and says so", async () => {
    const memory = createMemoryProvider();
    const server = await serve({ provider: memory.async, token: TOKEN, port: 0 });
    cleanups.push(async () => {
      await server.close();
    });

    await expect(
      connect(`ws://127.0.0.1:${String(server.port)}`, { token: "wrong" }),
    ).rejects.toMatchObject({
      data: { code: "EACCES" },
    });
  });

  it("serves one client at a time and refuses a second", async () => {
    const first = await serveAndConnect();
    const second = connect(`ws://127.0.0.1:${String(first.server.port)}`, { token: TOKEN });

    await expect(second).rejects.toBeDefined();
    await expect(first.provider.process.info({})).resolves.toMatchObject({ platform: "linux" });
  });
});
