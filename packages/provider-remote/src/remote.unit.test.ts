import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { toAsync } from "providers-contract/adapt.ts";
import { runConformance } from "providers-contract/conformance.ts";
import type { ConformanceTarget } from "providers-contract/conformance.ts";
import { isProviderError } from "providers-contract/errors.ts";
import { pause, pollUntil } from "providers-contract/polling.ts";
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
import type { SyncRemote } from "./bridge.ts";
import type { Transport } from "./transport.ts";

const TOKEN = "correct horse battery staple";
/** What a host whose file watcher starts asynchronously (macOS) needs before a change is seen. */
const WATCH_SETTLE_MS = 250;
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  await Promise.all(
    cleanups
      .splice(0)
      .reverse()
      .map(async (cleanup) => cleanup()),
  );
});

/** A memory provider served over a WebSocket in this thread, and an async client of it. */
async function serveAndConnect(): Promise<
  ConformanceTarget & { server: RunningServer; transport: Transport }
> {
  const memory = createMemoryProvider();
  memory.fs.mkdir({ path: "/conformance", recursive: true });
  const server = await serve({ provider: memory.async, token: TOKEN, port: 0 });
  const transport = await connect(`ws://127.0.0.1:${String(server.port)}`, { token: TOKEN });
  cleanups.push(async () => {
    transport.close();
    await server.close();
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
  const transport = await connect(`ws://127.0.0.1:${String(server.port)}`, { token: TOKEN });
  cleanups.push(async () => {
    transport.close();
    await server.close();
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
async function serveInThreadAndBlock(
  backend: "memory" | "node" = "memory",
): Promise<{ thread: ThreadServer; remote: SyncRemote }> {
  const thread = await serveInThread(TOKEN, backend);
  const remote = await startNodeSyncRemote({
    url: `ws://127.0.0.1:${String(thread.port)}`,
    token: TOKEN,
  });
  cleanups.push(async () => {
    remote.close();
    await thread.stop();
  });

  return { thread, remote };
}

runConformance("the remote provider through the blocking bridge", async () => {
  const { remote } = await serveInThreadAndBlock();

  return {
    provider: {
      fs: toAsync<"fs">(remote.provider.fs),
      exec: toAsync<"exec">(remote.provider.exec),
      process: toAsync<"process">(remote.provider.process),
      net: toAsync<"net">(remote.provider.net),
    },
    root: "/conformance",
  };
});

runConformance("the remote provider through the blocking bridge to a node provider", async () => {
  const { remote, thread } = await serveInThreadAndBlock("node");

  return {
    provider: {
      fs: toAsync<"fs">(remote.provider.fs),
      exec: toAsync<"exec">(remote.provider.exec),
      process: toAsync<"process">(remote.provider.process),
      net: toAsync<"net">(remote.provider.net),
    },
    root: thread.root,
  };
});

describe("a remote watch", () => {
  it("watch reports a change another connection made", async () => {
    const { provider, root } = nodeProvider();
    const remote = createRemoteProvider(duplexTo(provider.async, provider.endConnection));
    const file = `${root}/watched.txt`;
    writeFileSync(file, "one");
    const { id } = await remote.fs.watch({ path: file, recursive: false });
    await pause(WATCH_SETTLE_MS);
    // The change is made on the machine the provider serves, by something other than this client.
    writeFileSync(file, "two");
    const seen = await pollUntil(
      async () => remote.fs.changes({ id, cursor: 0 }),
      (result) => result.changes.length > 0,
    );

    expect(seen.changes[0]).toMatchObject({ path: file });
    await remote.fs.unwatch({ id });
  });
});

describe("the blocking bridge", () => {
  it("carries a payload larger than one chunk in both directions", async () => {
    const { remote } = await serveInThreadAndBlock();
    const big = Uint8Array.from({ length: 3 * 1024 * 1024 + 17 }, (_unused, index) => index % 251);

    remote.provider.fs.writeFile({ path: "/conformance/big.bin", data: big, flag: "w" });
    const back = remote.provider.fs.readFile({ path: "/conformance/big.bin" });

    expect(back.length).toBe(big.length);
    expect(back.every((byte, index) => byte === big[index])).toBe(true);
  });

  it("reports the server's error to the blocked caller as the same ProviderError", async () => {
    const { remote } = await serveInThreadAndBlock();
    let caught: unknown;
    try {
      remote.provider.fs.readFile({ path: "/conformance/absent" });
    } catch (error) {
      caught = error;
    }

    expect(isProviderError(caught) && caught.data).toMatchObject({
      code: "ENOENT",
      path: "/conformance/absent",
    });
  });

  it("gives up with EIO when the answer does not come in time", async () => {
    const thread = await serveInThread(TOKEN);
    const remote = await startNodeSyncRemote({
      url: `ws://127.0.0.1:${String(thread.port)}`,
      token: TOKEN,
      // The one limit covers the connection as well as each call, so it leaves a loaded host the time to connect.
      timeoutMs: 5_000,
    });
    cleanups.push(async () => {
      remote.close();
      await thread.stop();
    });
    await thread.stop();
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
