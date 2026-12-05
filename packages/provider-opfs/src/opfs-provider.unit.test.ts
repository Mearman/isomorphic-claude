import { MessageChannel, type MessagePort as WorkerMessagePort } from "node:worker_threads";
import { describe, expect, it } from "vitest";
import { runConformance } from "providers-contract/conformance.ts";
import type { OpfsRpcPort } from "./worker.ts";
import { attachOpfsWorkerPort } from "./worker.ts";
import { connectOpfsWorker } from "./worker-client.ts";
import { supportsOpfs, supportsSyncAccessHandle } from "./opfs-backend.ts";
import { deleteSession, listSessions, openSession } from "./session.ts";
import { createFakeOpfsCluster } from "./testing/fake-opfs.ts";

function adaptNodePort(port: Readonly<WorkerMessagePort>): OpfsRpcPort {
  const map = new Map<(event: Readonly<{ data?: unknown }>) => void, (data: unknown) => void>();

  return {
    postMessage: (message) => {
      port.postMessage(message);
    },
    addEventListener: (_type, listener) => {
      const wrapped = (data: unknown): void => {
        listener({ data });
      };
      map.set(listener, wrapped);
      port.on("message", wrapped);
    },
    removeEventListener: (_type, listener) => {
      const wrapped = map.get(listener);
      if (wrapped !== undefined) {
        port.off("message", wrapped);
        map.delete(listener);
      }
    },
    start: () => {
      port.start();
    },
  };
}

describe("provider-opfs (SyncAccessHandle worker path)", () => {
  runConformance(
    "opfs sync-access",
    async () => {
      const cluster = createFakeOpfsCluster({ syncAccess: true });
      const provider = await openSession("sync-conformance", {
        environment: cluster.environment(),
      });
      const root = await provider.fs.mkdtemp({ prefix: "/contract-" });

      return {
        provider,
        root,
        cleanup: async () => {
          provider.close();
          await Promise.resolve();
        },
      };
    },
    { capabilities: ["fs", "process", "net"] },
  );
});

describe("provider-opfs (async FileSystemFileHandle fallback)", () => {
  runConformance(
    "opfs async fallback",
    async () => {
      const cluster = createFakeOpfsCluster({ syncAccess: false });
      const provider = await openSession("async-conformance", {
        environment: cluster.environment(),
      });
      const root = await provider.fs.mkdtemp({ prefix: "/contract-" });

      return {
        provider,
        root,
        cleanup: async () => {
          provider.close();
          await Promise.resolve();
        },
      };
    },
    { capabilities: ["fs", "process", "net"] },
  );
});

describe("provider-opfs (worker MessagePort RPC)", () => {
  runConformance(
    "opfs worker port",
    async () => {
      const cluster = createFakeOpfsCluster({ syncAccess: true });
      const channel = new MessageChannel();
      const detach = attachOpfsWorkerPort(adaptNodePort(channel.port1), {
        environment: cluster.environment(),
      });
      const provider = await connectOpfsWorker(adaptNodePort(channel.port2), {
        session: "worker-conformance",
      });
      const root = await provider.fs.mkdtemp({ prefix: "/contract-" });

      return {
        provider,
        root,
        cleanup: async () => {
          provider.close();
          detach();
          channel.port1.close();
          channel.port2.close();
          await Promise.resolve();
        },
      };
    },
    { capabilities: ["fs", "process", "net"] },
  );
});

describe("provider-opfs specifics", () => {
  it("reports capability support from injected environments safely", async () => {
    const cluster = createFakeOpfsCluster({ syncAccess: true });
    expect(await supportsOpfs(cluster.environment())).toBe(true);
    expect(
      await supportsOpfs({
        storage: {
          getDirectory: async () => {
            await Promise.resolve();
            throw new Error("SecurityError");
          },
        },
      }),
    ).toBe(false);
    expect(supportsSyncAccessHandle({ createSyncAccessHandle: () => undefined })).toBe(true);
    expect(supportsSyncAccessHandle({})).toBe(false);
  });

  it("uses SyncAccessHandle when available, closes every handle immediately, and falls back otherwise", async () => {
    const cluster = createFakeOpfsCluster({ syncAccess: true });
    const workerSession = await openSession("mode-check", {
      environment: cluster.environment({ syncAccess: true }),
    });
    await workerSession.fs.writeFile({
      path: "/data.bin",
      data: new TextEncoder().encode("abcdef"),
      flag: "w",
    });
    const fd = await workerSession.fs.open({ path: "/data.bin", flags: "r+" });
    await workerSession.fs.write({
      fd,
      data: new TextEncoder().encode("XYZ"),
      position: 2,
    });
    const slice = await workerSession.fs.read({ fd, length: 6, position: 0 });
    await workerSession.fs.close({ fd });
    expect(new TextDecoder().decode(slice)).toBe("abXYZf");
    expect(workerSession.fs.accessMode()).toBe("sync-access");
    expect(cluster.stats().openSyncHandles).toBe(0);
    expect(cluster.stats().syncHandleOpens).toBeGreaterThan(0);
    workerSession.close();

    const asyncCluster = createFakeOpfsCluster({ syncAccess: false });
    const mainSession = await openSession("mode-check-async", {
      environment: asyncCluster.environment(),
    });
    await mainSession.fs.writeFile({
      path: "/hello.txt",
      data: new TextEncoder().encode("world"),
      flag: "w",
    });
    expect(mainSession.fs.accessMode()).toBe("async");
    expect(asyncCluster.stats().syncHandleOpens).toBe(0);
    expect(asyncCluster.stats().writableOpens).toBeGreaterThan(0);
    mainSession.close();
  });

  it("persists files across session reopens, lists sessions, and deletes removed sessions", async () => {
    const cluster = createFakeOpfsCluster({ syncAccess: true });
    const first = await openSession("alpha", { environment: cluster.environment() });
    await first.fs.mkdir({ path: "/work", recursive: true });
    await first.fs.writeFile({
      path: "/work/note.txt",
      data: new TextEncoder().encode("persisted"),
      flag: "w",
    });
    first.close();

    expect(await listSessions(cluster.environment())).toEqual(["alpha"]);

    const reopened = await openSession("alpha", { environment: cluster.environment() });
    const content = await reopened.fs.readFile({ path: "/work/note.txt" });
    expect(new TextDecoder().decode(content)).toBe("persisted");
    reopened.close();

    await deleteSession("alpha", cluster.environment());
    expect(await listSessions(cluster.environment())).toEqual([]);
  });

  it("serialises concurrent access via session locks and broadcasts live changes across tabs", async () => {
    const cluster = createFakeOpfsCluster({ syncAccess: true });
    const tabA = await openSession("shared", { environment: cluster.environment() });
    const tabB = await openSession("shared", { environment: cluster.environment() });
    const watch = await tabB.fs.watch({ path: "/", recursive: true });
    const seenOnB: string[] = [];
    const unsubscribe = tabB.fs.onChange((change) => {
      seenOnB.push(...change.paths);
    });

    await Promise.all([
      tabA.fs.writeFile({
        path: "/one.txt",
        data: new TextEncoder().encode("1"),
        flag: "w",
      }),
      tabA.fs.writeFile({
        path: "/two.txt",
        data: new TextEncoder().encode("2"),
        flag: "w",
      }),
      tabB.fs.writeFile({
        path: "/three.txt",
        data: new TextEncoder().encode("3"),
        flag: "w",
      }),
    ]);

    expect(cluster.stats().maxConcurrentLocks).toBe(1);
    expect(cluster.stats().lockAcquisitions).toBeGreaterThanOrEqual(3);

    await new Promise<void>((resolve) => {
      queueMicrotask(resolve);
    });

    const events = await tabB.fs.changes({ id: watch.id, cursor: 0 });
    expect(events.changes.some((change) => change.path === "/one.txt")).toBe(true);
    expect(seenOnB).toContain("/one.txt");
    expect(seenOnB).toContain("/two.txt");
    expect(await tabB.fs.readFile({ path: "/one.txt" })).toEqual(new TextEncoder().encode("1"));
    expect(await tabA.fs.readFile({ path: "/three.txt" })).toEqual(new TextEncoder().encode("3"));

    unsubscribe();
    await tabB.fs.unwatch({ id: watch.id });
    tabA.close();
    tabB.close();
  });

  it("frees unlinked file blobs only once the last open descriptor closes", async () => {
    const cluster = createFakeOpfsCluster({ syncAccess: true });
    const session = await openSession("orphans", { environment: cluster.environment() });
    await session.fs.writeFile({
      path: "/temp.txt",
      data: new TextEncoder().encode("alive"),
      flag: "w",
    });
    const beforeFiles = cluster.fileCount();
    const fd = await session.fs.open({ path: "/temp.txt", flags: "r+" });
    await session.fs.unlink({ path: "/temp.txt" });

    expect(cluster.fileCount()).toBe(beforeFiles);
    expect(new TextDecoder().decode(await session.fs.read({ fd, length: 5, position: 0 }))).toBe(
      "alive",
    );

    await session.fs.close({ fd });
    expect(cluster.fileCount()).toBe(beforeFiles - 1);
    session.close();
  });
});
