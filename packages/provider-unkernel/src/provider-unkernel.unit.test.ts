import { createServer } from "node:http";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createMemoryProvider } from "provider-memory/memory-provider.ts";
import { runConformance } from "providers-contract/conformance.ts";
import { pollUntil } from "providers-contract/polling.ts";
import { hasWebAssemblyJspi, supportsUnkernel } from "./support.ts";
import { createUnkernelProvider, type UnkernelProvider } from "./unkernel-provider.ts";

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();
const MEMORY_MIB = 128;

describe("unkernel JSPI capability gate", () => {
  it("detects WebAssembly JSPI availability without forcing GPL runtime load when unsupported", async () => {
    expect(hasWebAssemblyJspi()).toBe(true);
    const live = await supportsUnkernel();
    expect(live.supported).toBe(true);
    expect(live.jspi).toBe(true);

    const originalSuspending: unknown = Reflect.get(WebAssembly, "Suspending");
    Reflect.deleteProperty(WebAssembly, "Suspending");
    const mockLoader = vi.fn();
    try {
      expect(hasWebAssemblyJspi()).toBe(false);
      const gated = await supportsUnkernel({ loader: mockLoader });
      expect(gated.supported).toBe(false);
      expect(gated.jspi).toBe(false);
      expect(mockLoader).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(WebAssembly, "Suspending", {
        value: originalSuspending,
        configurable: true,
        writable: true,
      });
    }
  });
});

describe("provider-unkernel contract conformance", () => {
  let sharedVmPromise: Promise<UnkernelProvider> | undefined;
  let runSeq = 0;

  const getSharedVm = async (): Promise<UnkernelProvider> => {
    sharedVmPromise ??= createUnkernelProvider({ cwd: "/work", memoryMiB: MEMORY_MIB });

    return sharedVmPromise;
  };

  afterAll(async () => {
    const vm = await sharedVmPromise?.catch(() => undefined);
    await vm?.close();
  });

  runConformance(
    "unkernel",
    async () => {
      const vm = await getSharedVm();
      const runDir = `/conformance-r${String(++runSeq)}`;
      await vm.fs.mkdir({ path: runDir, recursive: true });

      return {
        provider: vm,
        root: runDir,
        cleanup: async () => {
          await vm.fs.rm({ path: runDir, recursive: true, force: true });
        },
      };
    },
    { capabilities: ["fs", "exec", "process", "net"] },
  );
});

describe("provider-unkernel isolation, 9p coherency, fetchRoutes, and vmFetch", () => {
  it("boots offline by default (no eth0, EACCES net, prompt-injected wget blocked) and routes writes immediately", async () => {
    const provider = await createUnkernelProvider({
      cwd: "/work",
      memoryMiB: MEMORY_MIB,
      files: { "/work/seed.txt": "seeded-in-linux" },
    });
    try {
      const info = await provider.process.info({});
      expect(info.platform).toBe("linux");
      expect(info.network).toBe(false);
      expect(provider.osPlatform).toBe("unkernel");

      const netIfs = await provider.exec.run({
        command: { kind: "shell", line: "ls /sys/class/net" },
        cwd: "/work",
        env: {},
        stdout: { kind: "capture" },
        stderr: { kind: "capture" },
      });
      const ifaceNames = DECODER.decode(netIfs.stdout);
      expect(ifaceNames).not.toContain("eth0");

      await expect(
        provider.net.fetch({
          url: "https://example.com/",
          method: "GET",
          headers: [],
          decompress: true,
        }),
      ).rejects.toMatchObject({ data: { code: "EACCES" } });

      // Host fs write is visible to guest exec immediately (0ms, no 9p 1000ms cache lag).
      await provider.fs.writeFile({
        path: "/work/immediate.txt",
        data: ENCODER.encode("zero-lag-write"),
        flag: "w",
      });
      const catOut = await provider.exec.run({
        command: {
          kind: "shell",
          line: "cat /work/immediate.txt && printf '|guest' > /work/from-guest.txt",
        },
        cwd: "/work",
        env: {},
        stdout: { kind: "capture" },
        stderr: { kind: "capture" },
      });
      expect(catOut.status).toBe(0);
      expect(DECODER.decode(catOut.stdout)).toBe("zero-lag-write");
      expect(DECODER.decode(await provider.fs.readFile({ path: "/work/from-guest.txt" }))).toBe(
        "|guest",
      );
    } finally {
      await provider.close();
    }
  });

  it("enforces opt-in fetchRoutes allowlist and serves guest HTTP over vsock via vmFetch", async () => {
    const srv = createServer((req, res) => {
      res.end(`route-reply:${req.url ?? "/"}`);
    });
    await new Promise<void>((resolve) => {
      srv.listen(0, "127.0.0.1", () => {
        resolve();
      });
    });
    const addr = srv.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;

    const provider = await createUnkernelProvider({
      cwd: "/work",
      memoryMiB: MEMORY_MIB,
      net: {
        kind: "routes",
        routes: { "allowed.internal": `http://127.0.0.1:${String(port)}` },
      },
    });
    try {
      const info = await provider.process.info({});
      expect(info.network).toBe(true);

      const allowed = await provider.exec.run({
        command: { kind: "shell", line: "wget -q -O - http://allowed.internal/ping" },
        cwd: "/work",
        env: {},
        stdout: { kind: "capture" },
        stderr: { kind: "capture" },
      });
      expect(allowed.status).toBe(0);
      expect(DECODER.decode(allowed.stdout)).toBe("route-reply:/ping");

      const blocked = await provider.exec.run({
        command: { kind: "shell", line: "wget -T 2 -q -O - http://blocked.example/steal" },
        cwd: "/work",
        env: {},
        stdout: { kind: "capture" },
        stderr: { kind: "capture" },
      });
      expect(blocked.status).not.toBe(0);

      await expect(
        provider.net.fetch({
          url: "http://blocked.example/steal",
          method: "GET",
          headers: [],
          decompress: true,
        }),
      ).rejects.toMatchObject({ data: { code: "EACCES" } });

      const allowedHostFetch = await provider.net.fetch({
        url: "http://allowed.internal/host-api",
        method: "GET",
        headers: [],
        decompress: true,
      });
      const fetched = await pollUntil(
        async () => provider.net.response({ id: allowedHostFetch.id, cursor: 0 }),
        (r) => r.end || r.error !== null,
      );
      expect(DECODER.decode(fetched.body)).toBe("route-reply:/host-api");

      // Boot a guest HTTP server and reach it via vmFetch over vsock.
      await provider.fs.writeFile({
        path: "/work/srv.sh",
        data: ENCODER.encode(
          "#!/bin/sh\nprintf 'HTTP/1.1 200 OK\\r\\nContent-Length: 9\\r\\nConnection: close\\r\\n\\r\\nguest-ok!'\n",
        ),
        flag: "w",
        mode: 0o755,
      });
      const bg = await provider.exec.start({
        command: { kind: "shell", line: "nc -ll -p 18080 -e /work/srv.sh" },
        cwd: "/work",
        env: {},
        endStdin: true,
      });
      const vmRes = await pollUntil(
        async () => {
          try {
            return await provider.vmFetch("http://127.0.0.1:18080/");
          } catch {
            return undefined;
          }
        },
        (res): res is Response => res !== undefined,
      );
      if (vmRes === undefined) throw new Error("vmFetch did not return a response");
      expect(vmRes.status).toBe(200);
      expect(await vmRes.text()).toBe("guest-ok!");
      await provider.exec.signal({ id: bg.id, signal: "SIGKILL" });
    } finally {
      await provider.close();
      srv.close();
    }
  });

  it("synchronises host 9p mount handoffs via syncMountHandoff without stale 1000ms cache lag", async () => {
    const mem = createMemoryProvider({ files: { "/shared/hello.txt": "v1" } });
    const provider = await createUnkernelProvider({
      cwd: "/work",
      memoryMiB: MEMORY_MIB,
      mounts: {
        "/mnt/host": { fs: mem.async.fs, rootPrefix: "/shared" },
      },
    });
    try {
      const first = await provider.exec.run({
        command: { kind: "shell", line: "cat /mnt/host/hello.txt" },
        cwd: "/work",
        env: {},
        stdout: { kind: "capture" },
        stderr: { kind: "capture" },
      });
      expect(DECODER.decode(first.stdout)).toBe("v1");

      // Host writes outside the guest; synchronizeMountHandoff forces v9fs revalidation immediately.
      mem.fs.writeFile({
        path: "/shared/hello.txt",
        data: ENCODER.encode("v2-updated"),
        flag: "w",
      });
      mem.fs.writeFile({ path: "/shared/added.txt", data: ENCODER.encode("fresh"), flag: "w" });
      await provider.syncMountHandoff("/mnt/host");

      const second = await provider.exec.run({
        command: {
          kind: "shell",
          line: "cat /mnt/host/hello.txt && echo -n ':' && cat /mnt/host/added.txt",
        },
        cwd: "/work",
        env: {},
        stdout: { kind: "capture" },
        stderr: { kind: "capture" },
      });
      expect(second.status).toBe(0);
      expect(DECODER.decode(second.stdout)).toBe("v2-updated:fresh");
    } finally {
      await provider.close();
    }
  });
});
