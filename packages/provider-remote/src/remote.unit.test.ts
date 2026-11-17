import { afterEach, describe, expect, it } from "vitest";
import { toAsync } from "providers-contract/adapt.ts";
import { runConformance } from "providers-contract/conformance.ts";
import type { ConformanceTarget } from "providers-contract/conformance.ts";
import { isProviderError } from "providers-contract/errors.ts";
import { createMemoryProvider } from "provider-memory/memory-provider.ts";
import { createRemoteProvider } from "./client.ts";
import { serve } from "./server.ts";
import type { RunningServer } from "./server.ts";
import { startNodeSyncRemote } from "./node-sync.ts";
import { serveInThread } from "./testing/serve-in-thread.ts";
import type { ThreadServer } from "./testing/serve-in-thread.ts";
import { connect } from "./websocket-transport.ts";
import type { SyncRemote } from "./bridge.ts";
import type { Transport } from "./transport.ts";

const TOKEN = "correct horse battery staple";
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

/** A memory provider served from its own thread, and the sync remote that blocks on it. */
async function serveInThreadAndBlock(): Promise<{ thread: ThreadServer; remote: SyncRemote }> {
  const thread = await serveInThread(TOKEN);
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
    },
    root: "/conformance",
  };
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
      timeoutMs: 200,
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

    expect(isProviderError(caught) && caught.data.code).toBe("EIO");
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
