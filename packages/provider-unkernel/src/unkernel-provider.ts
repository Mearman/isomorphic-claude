/**
 * Opt-in Unkernel Linux 7.x Dedicated Worker provider implementing `providers-contract`, keeping browser JS harness and credentials strictly outside `kwemu` emulation and booting offline (`net: undefined`) by default.
 */
import type { HostInfo } from "providers-contract/operations.ts";
import { resolveFrom } from "providers-contract/paths.ts";
import type { AsyncCapability, AsyncProvider } from "providers-contract/provider.ts";
import type { Fs, KernelHandle, KernelSource, MountsOption } from "unkernel/web";
import { createGuestExec } from "./guest-exec.ts";
import { createGuestFileSystem } from "./guest-fs.ts";
import { createContractMountFs, synchronizeMountHandoff } from "./mount-coherency.ts";
import { resolveUnkernelNet, type UnkernelNetOptions } from "./net-policy.ts";
import { hasWebAssemblyJspi, loadUnkernelRuntime, type UnkernelRuntimeModule } from "./support.ts";

const ENCODER = new TextEncoder();
const DEFAULT_MEMORY_MIB = 512;
const DEFAULT_CPU_COUNT = 1;
const BYTES_PER_MIB = 1_048_576;

/** Optional host-mounted filesystem configuration attached over 9p inside Unkernel. */
export interface UnkernelHostMount {
  readonly fs: AsyncCapability<"fs">;
  readonly readOnly?: boolean;
  readonly rootPrefix?: string;
}

/** Options configuring {@link createUnkernelProvider}. */
export interface UnkernelProviderOptions {
  /** Initial working directory inside the guest (created if absent, default `"/work"`). */
  readonly cwd?: string;
  /** Kernel memory size in MiB (default 512 MiB). */
  readonly memoryMiB?: number;
  /** Boot Unkernel inside a Dedicated Worker / Node worker thread (default `true`). */
  readonly worker?: boolean;
  /** Network configuration: omitted (`undefined`, default) boots airgapped without `eth0`. */
  readonly net?: UnkernelNetOptions;
  /** Optional host `AsyncCapability<"fs">` mounts bridged via 9p (`synchronizeMountHandoff` included). */
  readonly mounts?: Readonly<Record<string, UnkernelHostMount>>;
  /** Optional files seeded directly into the guest filesystem before returning. */
  readonly files?: Readonly<Record<string, Uint8Array | string>>;
  /** Custom kernel source override (e.g., hosted asset URL in browsers). */
  readonly kernel?: KernelSource;
  /** Override dynamic module loader (default loads `unkernel/node` or `unkernel/web`). */
  readonly target?: "web" | "node";
  readonly loader?: () => Promise<UnkernelRuntimeModule>;
  /** Maximum concurrent processes tracked by `exec`. */
  readonly maxProcesses?: number;
}

/** Running Unkernel sandbox provider exposing `providers-contract`, guest HTTP `vmFetch`, and mount handoff sync. */
export interface UnkernelProvider extends AsyncProvider {
  readonly osPlatform: "unkernel";
  readonly kernel: KernelHandle;
  /** Issues an HTTP/1.1 fetch into a server listening on the guest's `127.0.0.1` loopback over vsock (`#196`). */
  readonly vmFetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  /** Flushes and revalidates a 9p host mount boundary to eliminate `metatimeout=1000` stale cache lag. */
  readonly syncMountHandoff: (guestMountPath: string, timeoutMs?: number) => Promise<void>;
  /** Stops the guest kernel and cleans up pipes, mounts, and network backends. */
  readonly close: () => Promise<void>;
}

/**
 * Boots an isolated Unkernel Linux 7.x worker (`net: undefined` by default) gated on WebAssembly JSPI support and returns a full `providers-contract` `AsyncProvider`.
 */
export async function createUnkernelProvider(
  options: Readonly<UnkernelProviderOptions> = {},
): Promise<UnkernelProvider> {
  if (!hasWebAssemblyJspi() && options.loader === undefined) {
    throw new Error(
      "Unkernel requires WebAssembly JSPI (Chrome/Edge 137+, Firefox 153+, Safari 27+, or Node 24+)",
    );
  }

  const runtime = await (options.loader?.() ?? loadUnkernelRuntime(options.target));
  const useWorker =
    options.net?.kind === "policy" && options.net.worker === false
      ? false
      : (options.worker ?? true);

  const resolvedNet = resolveUnkernelNet(options.net, runtime, useWorker);

  let adaptedMounts: MountsOption | undefined;
  if (options.mounts !== undefined) {
    const entries: Record<string, { readonly fs: Fs; readonly readOnly?: boolean }> = {};
    for (const [guestPath, cfg] of Object.entries(options.mounts)) {
      entries[resolveFrom("/", guestPath)] = {
        fs: createContractMountFs(cfg.fs, {
          ...(cfg.readOnly === undefined ? {} : { readOnly: cfg.readOnly }),
          ...(cfg.rootPrefix === undefined ? {} : { rootPrefix: cfg.rootPrefix }),
        }),
        ...(cfg.readOnly === undefined ? {} : { readOnly: cfg.readOnly }),
      };
    }
    adaptedMounts = entries;
  }

  const memoryMiB = options.memoryMiB ?? DEFAULT_MEMORY_MIB;
  let kernel: KernelHandle;
  try {
    kernel = await runtime.createKernel({
      worker: useWorker,
      memoryMiB,
      ...(options.kernel === undefined ? {} : { kernel: options.kernel }),
      ...(resolvedNet.kernelNet === undefined ? {} : { net: resolvedNet.kernelNet }),
      ...(adaptedMounts === undefined ? {} : { mounts: adaptedMounts }),
    });
  } catch (error) {
    resolvedNet.close();
    throw error;
  }

  const cwd = resolveFrom("/", options.cwd ?? "/work");
  const guestFs = await createGuestFileSystem(kernel);
  await guestFs.fs.mkdir({ path: cwd, recursive: true });
  await guestFs.fs.mkdir({ path: "/tmp", recursive: true });

  if (options.files !== undefined) {
    await Promise.all(
      Object.entries(options.files).map(async ([rawPath, content]) => {
        const abs = resolveFrom("/", rawPath);
        const parent = abs.slice(0, abs.lastIndexOf("/")) || "/";
        await guestFs.fs.mkdir({ path: parent, recursive: true });
        const bytes =
          typeof content === "string" ? ENCODER.encode(content) : new Uint8Array(content);
        await guestFs.fs.writeFile({ path: abs, data: bytes, flag: "w" });
      }),
    );
  }

  const guestExec = createGuestExec(kernel, guestFs.fs, options.maxProcesses);
  const totalBytes = memoryMiB * BYTES_PER_MIB;

  const hostInfo: HostInfo = {
    platform: "linux",
    arch: "arm64",
    release: "unkernel-7",
    hostname: "unkernel",
    homedir: "/root",
    tmpdir: "/tmp",
    username: "root",
    uid: 0,
    gid: 0,
    shell: "/bin/sh",
    background: true,
    network: resolvedNet.enabled,
    cpuCount: DEFAULT_CPU_COUNT,
    totalMemory: totalBytes,
    freeMemory: totalBytes,
    cwd,
    env: {
      HOME: "/root",
      PATH: "/usr/local/bin:/usr/bin:/bin:/sbin:/usr/sbin",
      SHELL: "/bin/sh",
      USER: "root",
    },
  };

  return {
    osPlatform: "unkernel",
    kernel,
    fs: guestFs.fs,
    exec: guestExec.exec,
    net: resolvedNet.netCapability,
    process: {
      info: async () => {
        await Promise.resolve();

        return hostInfo;
      },
    },
    vmFetch: async (input, init) => kernel.fetch(input, init),
    syncMountHandoff: async (guestMountPath, timeoutMs) =>
      synchronizeMountHandoff(kernel, guestMountPath, timeoutMs),
    close: async () => {
      await guestExec.endAll();
      await guestFs.dispose();
      resolvedNet.close();
      await kernel.stop().catch(() => undefined);
    },
  };
}
