import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PreviewContainer, PreviewDocument, PreviewIframe } from "preview-sandbox/sandbox.ts";
import { createFakeFsaVolume } from "provider-fsa/testing/fake-fsa.ts";
import { createFakeOpfsCluster } from "provider-opfs/testing/fake-opfs.ts";
import { createNodeProvider } from "provider-node/node-provider.ts";
import { serve } from "provider-remote/server.ts";
import { pollUntil } from "providers-contract/polling.ts";
import { hasWebAssemblyJspi } from "./capabilities.ts";
import { createIsobox } from "./isobox.ts";

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();
const DEFAULT_UNKERNEL_MIB = 128;
const SECRET_TOKEN = "isobox-secret-token-value-999";
const RPC_TIMEOUT_MS = 3000;
const EXPECTED_QJS_SUM = "42";
const HTTP_OK = 200;

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

function createNodeDomFixture(): {
  readonly container: PreviewContainer & { readonly count: () => number };
  readonly documentFactory: () => PreviewDocument;
} {
  const attached = new Set<PreviewIframe>();

  const makeIframe = (): PreviewIframe => {
    const attrs = new Map<string, string>();
    const node: PreviewIframe = {
      srcdoc: "",
      contentWindow: null,
      setAttribute: (name, value) => {
        attrs.set(name, value);
      },
      getAttribute: (name) => attrs.get(name) ?? null,
      addEventListener: () => undefined,
      remove: () => {
        attached.delete(node);
      },
    };

    return node;
  };

  return {
    container: {
      append: (node) => {
        attached.add(node);
      },
      count: () => attached.size,
    },
    documentFactory: () => ({
      createElement: () => makeIframe(),
    }),
  };
}

async function sendBrokerRpc(
  port: Readonly<MessagePort>,
  request: Readonly<{ id: string; op: string; payload: Readonly<Record<string, unknown>> }>,
): Promise<{ readonly ok: boolean; readonly result?: unknown; readonly error?: string }> {
  return new Promise((resolve, reject) => {
    const id = request.id;
    const onMessage = (event: MessageEvent<unknown>): void => {
      if (
        typeof event.data === "object" &&
        event.data !== null &&
        Reflect.get(event.data, "id") === id
      ) {
        port.removeEventListener("message", onMessage);
        const ok = Reflect.get(event.data, "ok") === true;
        const result: unknown = Reflect.get(event.data, "result");
        const errorVal: unknown = Reflect.get(event.data, "error");
        const error =
          typeof errorVal === "string"
            ? errorVal
            : typeof errorVal === "object" && errorVal !== null
              ? String(Reflect.get(errorVal, "message") ?? "")
              : undefined;
        resolve({
          ok,
          ...(result === undefined ? {} : { result }),
          ...(error === undefined ? {} : { error }),
        });
      }
    };
    port.addEventListener("message", onMessage);
    port.start();
    port.postMessage({ kind: "request", id, op: request.op, payload: request.payload });
    setTimeout(() => {
      port.removeEventListener("message", onMessage);
      reject(new Error(`broker rpc timed out for ${id}`));
    }, RPC_TIMEOUT_MS);
  });
}

describe("packages/isobox tiered facade", () => {
  it("runs Tier 1 memory + wasm-tools (git, rg, quickjs, esbuild) and enforces fail-closed offline net & preview policy", async () => {
    const box = await createIsobox({
      storage: {
        kind: "memory",
        files: {
          "/work/src/index.ts": `export const msg = "hello ${SECRET_TOKEN}";`,
          "/work/README.md": `Isobox Tier 1 workspace (${SECRET_TOKEN})`,
          "/secrets/key.txt": SECRET_TOKEN,
        },
      },
      policy: {
        allowedRoots: ["/work"],
        redaction: { secretValues: [SECRET_TOKEN] },
      },
    });
    const dom = createNodeDomFixture();
    const preview = box.createPreview({
      html: "<h1>Preview</h1>",
      container: dom.container,
      documentFactory: dom.documentFactory,
    });
    try {
      expect(dom.container.count()).toBe(1);
      expect(box.tier).toBe("wasm-tools");
      expect(box.storageKind).toBe("memory");
      expect(box.tools).toBeDefined();

      // Wasm git init + ripgrep + quickjs over memory storage via box.exec & box.tools
      const initRes = await box.exec.run({
        command: { kind: "program", file: "git", args: ["init"] },
        cwd: "/work",
        env: {},
        stdout: { kind: "capture" },
        stderr: { kind: "capture" },
      });
      expect(initRes.status).toBe(0);

      const rgRes = await box.exec.run({
        command: { kind: "program", file: "rg", args: ["Isobox", "README.md"] },
        cwd: "/work",
        env: {},
        stdout: { kind: "capture" },
        stderr: { kind: "capture" },
      });
      expect(rgRes.status).toBe(0);
      expect(DECODER.decode(rgRes.stdout)).toContain("Isobox Tier 1 workspace");

      const qjsRes = await box.tools?.quickjs({
        fs: box.fs,
        cwd: "/work",
        code: "console.log(19 + 23);",
      });
      expect(qjsRes?.status).toBe(0);
      expect(DECODER.decode(qjsRes?.stdout)).toContain(EXPECTED_QJS_SUM);

      // Offline by default
      await expect(
        box.net.fetch({
          url: "https://example.com/",
          method: "GET",
          headers: [],
          decompress: true,
        }),
      ).rejects.toMatchObject({ data: { code: "EACCES" } });

      // Preview enforces fail-closed policy: read allowed + secret redacted, write & outside root denied.
      const readAllowed = await sendBrokerRpc(preview.clientPort, {
        id: "read-readme",
        op: "fs.readFile",
        payload: { path: "/work/README.md" },
      });
      expect(readAllowed.ok).toBe(true);
      const readText = String(readAllowed.result);
      expect(readText).toContain("Isobox Tier 1 workspace");
      expect(readText).not.toContain(SECRET_TOKEN);

      const outsideRead = await sendBrokerRpc(preview.clientPort, {
        id: "read-secret",
        op: "fs.readFile",
        payload: { path: "/secrets/key.txt" },
      });
      expect(outsideRead.ok).toBe(false);

      const writeDenied = await sendBrokerRpc(preview.clientPort, {
        id: "write-denied",
        op: "fs.writeFile",
        payload: { path: "/work/evil.txt", content: "x" },
      });
      expect(writeDenied.ok).toBe(false);
    } finally {
      await box.close();
    }
    expect(preview.isRevoked()).toBe(true);
    expect(dom.container.count()).toBe(0);
  });

  it("opens Tier 1 browser persistence layers (idb, opfs, and fsa mounted over idb)", async () => {
    const idbFactory = new IDBFactory();
    const idbBox = await createIsobox({
      storage: {
        kind: "idb",
        sessionId: "isobox-idb-test",
        environment: { indexedDB: idbFactory, keyRange: IDBKeyRange },
      },
    });
    try {
      await idbBox.fs.mkdir({ path: "/work", recursive: true });
      await idbBox.fs.writeFile({
        path: "/work/note.txt",
        data: ENCODER.encode("idb-persisted"),
        flag: "w",
      });
      expect(DECODER.decode(await idbBox.fs.readFile({ path: "/work/note.txt" }))).toBe(
        "idb-persisted",
      );
    } finally {
      await idbBox.close();
    }

    const opfsCluster = createFakeOpfsCluster();
    const opfsBox = await createIsobox({
      storage: {
        kind: "opfs",
        sessionId: "isobox-opfs-test",
        environment: opfsCluster.environment(),
      },
    });
    try {
      await opfsBox.fs.mkdir({ path: "/work", recursive: true });
      await opfsBox.fs.writeFile({
        path: "/work/opfs.txt",
        data: ENCODER.encode("opfs-persisted"),
        flag: "w",
      });
      expect(DECODER.decode(await opfsBox.fs.readFile({ path: "/work/opfs.txt" }))).toBe(
        "opfs-persisted",
      );
    } finally {
      await opfsBox.close();
    }

    const volume = createFakeFsaVolume({ name: "mounted-repo", initialPermission: "granted" });
    const fsaBox = await createIsobox({
      storage: {
        kind: "fsa",
        sessionId: "isobox-fsa-test",
        handle: volume.handle,
        mountPath: "/work",
        baseStorage: "idb",
        idbEnvironment: { indexedDB: idbFactory, keyRange: IDBKeyRange },
      },
    });
    try {
      await fsaBox.fs.writeFile({
        path: "/work/local.ts",
        data: ENCODER.encode("export const v = 1;"),
        flag: "w",
      });
      await fsaBox.fs.mkdir({ path: "/home/user/.claude", recursive: true });
      await fsaBox.fs.writeFile({
        path: "/home/user/.claude/state.json",
        data: ENCODER.encode("{}"),
        flag: "w",
      });

      const localFile = await volume.handle.getFileHandle("local.ts");
      expect(await (await localFile.getFile()).text()).toBe("export const v = 1;");
    } finally {
      await fsaBox.close();
    }
  });

  it("gates Tier 2 unkernel cleanly on WebAssembly JSPI without loading provider-unkernel when unavailable", async () => {
    expect(hasWebAssemblyJspi()).toBe(true);
    const origSuspending: unknown = Reflect.get(WebAssembly, "Suspending");
    Reflect.deleteProperty(WebAssembly, "Suspending");
    const mockProviderLoader = vi.fn();
    try {
      expect(hasWebAssemblyJspi()).toBe(false);
      await expect(
        createIsobox({
          runtime: {
            kind: "unkernel",
            providerLoader: mockProviderLoader,
          },
        }),
      ).rejects.toMatchObject({ data: { code: "ENOSYS" } });
      expect(mockProviderLoader).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(WebAssembly, "Suspending", {
        value: origSuspending,
        configurable: true,
        writable: true,
      });
    }
  });

  it("runs Tier 2 unkernel mounted over storage and bridges vmFetch through preview-sandbox", async () => {
    const box = await createIsobox({
      storage: {
        kind: "memory",
        files: { "/seed.txt": "from-host-storage" },
      },
      runtime: {
        kind: "unkernel",
        cwd: "/work",
        memoryMiB: DEFAULT_UNKERNEL_MIB,
        mountStorageAt: "/mnt/host",
      },
      policy: {
        allowedOperations: new Set(["fs.readFile", "fs.stat", "vm.fetch"]),
        allowedRoots: ["/work"],
        redaction: { secretValues: [SECRET_TOKEN] },
      },
    });
    const dom = createNodeDomFixture();
    const preview = box.createPreview({
      html: "<div>unkernel</div>",
      documentFactory: dom.documentFactory,
    });
    try {
      expect(box.tier).toBe("unkernel");
      const mountRead = await box.exec.run({
        command: { kind: "shell", line: "cat /mnt/host/seed.txt" },
        cwd: "/work",
        env: {},
        stdout: { kind: "capture" },
        stderr: { kind: "capture" },
      });
      expect(mountRead.status).toBe(0);
      expect(DECODER.decode(mountRead.stdout)).toBe("from-host-storage");

      const payload = `ok:${SECRET_TOKEN}`;
      await box.fs.writeFile({
        path: "/work/srv.sh",
        data: ENCODER.encode(
          `#!/bin/sh\nprintf 'HTTP/1.1 200 OK\\r\\nContent-Length: ${String(payload.length)}\\r\\nConnection: close\\r\\n\\r\\n%s' '${payload}'\n`,
        ),
        flag: "w",
        mode: 0o755,
      });
      const srv = await box.exec.start({
        command: { kind: "shell", line: "nc -ll -p 18081 -e /work/srv.sh" },
        cwd: "/work",
        env: {},
        endStdin: true,
      });
      const rpcReply = await pollUntil(
        async () => {
          const res = await sendBrokerRpc(preview.clientPort, {
            id: `vmf-${String(Date.now())}`,
            op: "vm.fetch",
            payload: { url: "http://127.0.0.1:18081/", init: { method: "GET" } },
          });

          return res.ok ? res : undefined;
        },
        (val): val is { readonly ok: true; readonly result: unknown } => val !== undefined,
      );
      await box.exec.signal({ id: srv.id, signal: "SIGKILL" });
      expect(rpcReply).toBeDefined();
      expect(Reflect.get(rpcReply?.result ?? {}, "status")).toBe(HTTP_OK);
      const bodyText = String(Reflect.get(rpcReply?.result ?? {}, "bodyText") ?? "");
      expect(bodyText).not.toContain(SECRET_TOKEN);

      await expect(
        box.net.fetch({
          url: "https://example.com/",
          method: "GET",
          headers: [],
          decompress: true,
        }),
      ).rejects.toMatchObject({ data: { code: "EACCES" } });
    } finally {
      await box.close();
    }
    expect(preview.isRevoked()).toBe(true);
  });

  it("connects Tier 3 remote runtime to a remote provider server and cleanly tears down previews on close", async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "isobox-remote-")));
    tempDirs.push(root);
    const nodeProvider = createNodeProvider({
      root,
      allowExec: true,
      osSandbox: "off",
    });
    const server = await serve({
      provider: nodeProvider.async,
      port: 0,
      token: "isobox-agent-token",
      onClientClose: () => {
        nodeProvider.endConnection();
      },
    });
    try {
      const box = await createIsobox({
        runtime: {
          kind: "remote",
          url: `ws://127.0.0.1:${String(server.port)}`,
          token: "isobox-agent-token",
        },
        policy: {
          allowedOperations: new Set(["fs.readFile"]),
          allowedRoots: [root],
        },
      });
      const dom = createNodeDomFixture();
      const preview = box.createPreview({
        html: "<div>remote</div>",
        documentFactory: dom.documentFactory,
      });
      try {
        expect(box.tier).toBe("remote");
        expect(box.storageKind).toBe("remote");
        await box.fs.writeFile({
          path: path.join(root, "remote.txt"),
          data: ENCODER.encode("remote-ok"),
          flag: "w",
        });
        const run = await box.exec.run({
          command: { kind: "shell", line: "cat remote.txt" },
          cwd: root,
          env: {},
          stdout: { kind: "capture" },
          stderr: { kind: "capture" },
        });
        expect(run.status).toBe(0);
        expect(DECODER.decode(run.stdout)).toBe("remote-ok");

        const readRemote = await sendBrokerRpc(preview.clientPort, {
          id: "remote-read",
          op: "fs.readFile",
          payload: { path: path.join(root, "remote.txt") },
        });
        expect(readRemote.ok).toBe(true);
        expect(readRemote.result).toBe("remote-ok");
      } finally {
        await box.close();
      }
      expect(preview.isRevoked()).toBe(true);
    } finally {
      await server.close();
      nodeProvider.endConnection();
    }
  });
});
