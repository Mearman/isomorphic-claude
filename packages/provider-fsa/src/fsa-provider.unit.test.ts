import { Worker } from "node:worker_threads";
import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { runConformance } from "providers-contract/conformance.ts";
import { isProviderError } from "providers-contract/errors.ts";
import { createMemoryExec } from "provider-memory/exec/memory-exec.ts";
import { createMemoryProvider } from "provider-memory/memory-provider.ts";
import { createSyncRemote } from "provider-remote/bridge.ts";
import { pickLocalDirectory, supportsDirectoryPicker } from "./fsa-handles.ts";
import { createFsaFileSystem } from "./fsa-fs.ts";
import {
  listDirectoryHandles,
  loadDirectoryHandle,
  removeDirectoryHandle,
  restoreDirectoryMount,
  saveDirectoryHandle,
} from "./handle-store.ts";
import { createMountedFileSystem } from "./mount.ts";
import { createFsaProvider, openStoredDirectorySession } from "./session.ts";
import { createFakeFsaVolume } from "./testing/fake-fsa.ts";

describe("provider-fsa", () => {
  runConformance(
    "fsa",
    async () => {
      const volume = createFakeFsaVolume({ name: "conformance" });
      const provider = createFsaProvider(volume.handle, { id: "conformance" });
      const root = await provider.fs.mkdtemp({ prefix: "/fsa-" });

      return {
        provider,
        root,
        cleanup: async () => {
          await Promise.resolve();
          provider.close();
        },
      };
    },
    { capabilities: ["fs", "process", "net"] },
  );
});

describe("provider-fsa specifics", () => {
  it("feature-detects showDirectoryPicker and rejects pickLocalDirectory when unsupported", async () => {
    expect(supportsDirectoryPicker({})).toBe(false);
    await expect(pickLocalDirectory({ environment: {} })).rejects.toMatchObject({
      data: { code: "ENOSYS" },
    });

    const volume = createFakeFsaVolume({ name: "picked" });
    expect(
      supportsDirectoryPicker({
        showDirectoryPicker: async () => Promise.resolve(volume.handle),
      }),
    ).toBe(true);
    const chosen = await pickLocalDirectory({
      id: "test-mount",
      environment: { showDirectoryPicker: async () => Promise.resolve(volume.handle) },
    });
    expect(chosen.name).toBe("picked");
  });

  it("persists handles in IndexedDB and re-verifies readwrite permission across reloads", async () => {
    const idb = new IDBFactory();
    const volume = createFakeFsaVolume({ name: "repo", initialPermission: "granted" });
    const handleRegistry = new Map<string, unknown>();
    let tokenCounter = 1;
    const env = {
      indexedDB: idb,
      handleCodec: {
        encode: (handle: unknown) => {
          const token = `handle-${String(tokenCounter++)}`;
          handleRegistry.set(token, handle);

          return token;
        },
        decode: (stored: unknown) =>
          typeof stored === "string" ? handleRegistry.get(stored) : undefined,
      },
    };

    await saveDirectoryHandle("session-1", volume.handle, env);
    expect(await listDirectoryHandles(env)).toHaveLength(1);
    expect((await loadDirectoryHandle("session-1", env))?.name).toBe("repo");

    // Simulate reload: Chromium resets handle permission to `"prompt"`.
    volume.setPermission("prompt", "readwrite");
    const blocked = await restoreDirectoryMount("session-1", { environment: env });
    expect(blocked?.permission).toBe("prompt");
    await expect(
      openStoredDirectorySession("session-1", { environment: env }),
    ).rejects.toMatchObject({ data: { code: "EACCES" } });

    // Re-prompt inside a user gesture grants access again.
    volume.setPromptResult("granted");
    const reopened = await openStoredDirectorySession("session-1", {
      requestPermission: true,
      environment: env,
    });
    await reopened.fs.writeFile({
      path: "/README.md",
      data: new TextEncoder().encode("local-dir-ok"),
      flag: "w",
    });
    expect(volume.readExternalFile("README.md")).toBe("local-dir-ok");

    // Write denial surfaces as EACCES on writes, and read denial blocks reads.
    volume.setPermission("denied", "readwrite");
    await expect(
      reopened.fs.writeFile({
        path: "/README.md",
        data: new TextEncoder().encode("blocked"),
        flag: "w",
      }),
    ).rejects.toMatchObject({ data: { code: "EACCES" } });
    volume.setPermission("denied", "read");
    await expect(reopened.fs.readFile({ path: "/README.md" })).rejects.toMatchObject({
      data: { code: "EACCES" },
    });

    await removeDirectoryHandle("session-1", env);
    expect(await listDirectoryHandles(env)).toEqual([]);
  });

  it("reads external host directory edits live without polluting the host folder", async () => {
    const volume = createFakeFsaVolume({ name: "clean-dir" });
    const fs = createFsaFileSystem(volume.handle);
    await fs.mkdir({ path: "/work", recursive: true });
    await fs.writeFile({
      path: "/work/initial.txt",
      data: new TextEncoder().encode("first"),
      flag: "w",
    });
    expect(volume.listRootNames()).toEqual(["work"]);

    volume.writeExternalFile("work/edited-outside.txt", "from-host-editor");
    expect(new TextDecoder().decode(await fs.readFile({ path: "/work/edited-outside.txt" }))).toBe(
      "from-host-editor",
    );
    const entries = await fs.readdir({ path: "/work" });
    expect(entries.map((entry) => entry.name)).toEqual(["edited-outside.txt", "initial.txt"]);
  });

  it("mounts a local directory at /work while keeping browser metadata in the base store", async () => {
    const base = createMemoryProvider();
    const volume = createFakeFsaVolume({ name: "host-project" });
    volume.writeExternalFile("app.ts", "console.log(1);\n");
    const localFs = createFsaFileSystem(volume.handle);
    const composite = createMountedFileSystem({
      base: base.async.fs,
      mountPath: "/work",
      mounted: localFs,
    });

    await composite.mkdir({ path: "/home/user/.claude", recursive: true });
    await composite.writeFile({
      path: "/home/user/.claude/state.json",
      data: new TextEncoder().encode("{}"),
      flag: "w",
    });
    await composite.writeFile({
      path: "/work/created.txt",
      data: new TextEncoder().encode("in-host-folder"),
      flag: "w",
    });

    expect(volume.listRootNames()).toEqual(["app.ts", "created.txt"]);
    expect(volume.readExternalFile("created.txt")).toBe("in-host-folder");
    expect(new TextDecoder().decode(await composite.readFile({ path: "/work/app.ts" }))).toBe(
      "console.log(1);\n",
    );
    expect(
      isProviderError(
        await composite
          .rename({ from: "/work/app.ts", to: "/home/user/app.ts" })
          .catch((err: unknown) => err),
      ),
    ).toBe(true);
    composite.unmount();
  });

  it("pairs file operations with the in-memory shell, coreutils, and ripgrep over a worker bridge", async () => {
    const worker = new Worker(new URL("./testing/bridge-thread-worker.ts", import.meta.url));
    const workerErrors: unknown[] = [];
    worker.on("error", (err) => {
      workerErrors.push(err);
    });
    await new Promise<void>((resolve, reject) => {
      const onMsg = (msg: unknown): void => {
        if (typeof msg === "object" && msg !== null && Reflect.get(msg, "type") === "ready") {
          worker.off("message", onMsg);
          resolve();
        }
      };
      worker.on("message", onMsg);
      worker.once("error", reject);
    });
    const remote = createSyncRemote({
      worker: {
        postMessage: (message) => {
          worker.postMessage(message);
        },
        terminate: async () => {
          await worker.terminate();
        },
      },
      timeoutMs: 10_000,
    });

    try {
      expect(remote.provider.fs.stat({ path: "/src", follow: true }).type).toBe("directory");
      const exec = createMemoryExec(remote.provider.fs);
      const rg = exec.run({
        command: { kind: "program", file: "rg", args: ["fsa-hello", "/src"] },
        cwd: "/",
        env: { PATH: "/bin" },
        stdout: { kind: "capture" },
        stderr: { kind: "capture" },
      });
      expect({
        status: rg.status,
        stderr: new TextDecoder().decode(rg.stderr),
        workerErrors: workerErrors.map((e) => (e instanceof Error ? e.message : String(e))),
      }).toEqual({ status: 0, stderr: "", workerErrors: [] });
      expect(new TextDecoder().decode(rg.stdout)).toContain("src/hello.ts");

      const shell = exec.run({
        command: {
          kind: "shell",
          line: "cat /src/hello.ts > /src/copied.txt && cat /src/copied.txt",
        },
        cwd: "/",
        env: { PATH: "/bin" },
        stdout: { kind: "capture" },
        stderr: { kind: "capture" },
      });
      expect(shell.status).toBe(0);
      expect(new TextDecoder().decode(shell.stdout)).toContain("fsa-hello");
    } finally {
      await remote.close();
    }
  });
});
