/**
 * Provider factory and session lifecycle wrapping a local `FileSystemDirectoryHandle`.
 */
import { toAsync } from "providers-contract/adapt.ts";
import { providerError } from "providers-contract/errors.ts";
import type { HostInfo } from "providers-contract/operations.ts";
import type { AsyncCapability, AsyncProvider } from "providers-contract/provider.ts";
import { refusedNet } from "providers-contract/refused-net.ts";
import {
  createFsaFileSystem,
  type CreateFsaFileSystemOptions,
  type FsaFileSystem,
} from "./fsa-fs.ts";
import type { FsaDirectoryHandle, FsaEnvironment } from "./fsa-handles.ts";
import { verifyPermission } from "./fsa-handles.ts";
import { restoreDirectoryMount } from "./handle-store.ts";

const DEFAULT_CPU_COUNT = 4;
const KIB = 1024;
const GIB = KIB * KIB * KIB;
const GIB_TOTAL = 4;
const GIB_FREE = 2;
const DEFAULT_TOTAL_MEMORY = GIB_TOTAL * GIB;
const DEFAULT_FREE_MEMORY = GIB_FREE * GIB;
const OWNER_ID = 1000;

/** Overrides for synthetic host information reported by `provider.process.info`. */
export type FsaHostOverrides = Partial<
  Pick<
    HostInfo,
    | "platform"
    | "arch"
    | "release"
    | "hostname"
    | "homedir"
    | "tmpdir"
    | "username"
    | "uid"
    | "gid"
    | "shell"
    | "cpuCount"
    | "totalMemory"
    | "freeMemory"
    | "cwd"
    | "env"
  >
>;

/** Options for constructing an {@link FsaProvider}. */
export interface CreateFsaProviderOptions extends CreateFsaFileSystemOptions {
  readonly id?: string;
  readonly host?: FsaHostOverrides;
  readonly exec?: AsyncCapability<"exec">;
}

/** Local directory `AsyncProvider` backed by a browser `FileSystemDirectoryHandle`. */
export interface FsaProvider extends AsyncProvider {
  readonly id: string;
  readonly directoryName: string;
  readonly fs: FsaFileSystem;
  readonly close: () => void;
}

function defaultCpuCount(): number {
  const nav: unknown = Reflect.get(globalThis, "navigator");
  if (typeof nav === "object" && nav !== null) {
    const count: unknown = Reflect.get(nav, "hardwareConcurrency");
    if (typeof count === "number" && Number.isInteger(count) && count > 0) return count;
  }

  return DEFAULT_CPU_COUNT;
}

function hostFor(overrides?: Readonly<FsaHostOverrides>): HostInfo {
  return {
    platform: overrides?.platform ?? "browser",
    arch: overrides?.arch ?? "wasm32",
    release: overrides?.release ?? "1.0.0",
    hostname: overrides?.hostname ?? "local-directory",
    homedir: overrides?.homedir ?? "/home/user",
    tmpdir: overrides?.tmpdir ?? "/tmp",
    username: overrides?.username ?? "user",
    uid: overrides?.uid ?? OWNER_ID,
    gid: overrides?.gid ?? OWNER_ID,
    shell: overrides?.shell ?? "/bin/bash",
    cpuCount: overrides?.cpuCount ?? defaultCpuCount(),
    totalMemory: overrides?.totalMemory ?? DEFAULT_TOTAL_MEMORY,
    freeMemory: overrides?.freeMemory ?? DEFAULT_FREE_MEMORY,
    background: false,
    network: false,
    cwd: overrides?.cwd ?? "/work",
    env: { ...(overrides?.env ?? {}) },
  };
}

function unsupportedExec(op: string): () => Promise<never> {
  return async () => {
    await Promise.resolve();
    throw providerError("ENOSYS", `exec.${op}`);
  };
}

function unimplementedExec(): AsyncCapability<"exec"> {
  return {
    run: unsupportedExec("run"),
    start: unsupportedExec("start"),
    read: unsupportedExec("read"),
    write: unsupportedExec("write"),
    signal: unsupportedExec("signal"),
    release: unsupportedExec("release"),
  };
}

/** Creates an {@link FsaProvider} directly over a granted `FileSystemDirectoryHandle`. */
export function createFsaProvider(
  handle: Readonly<FsaDirectoryHandle>,
  options: Readonly<CreateFsaProviderOptions> = {},
): FsaProvider {
  const fs = createFsaFileSystem(handle, {
    ...(options.skipPermissionCheck === undefined
      ? {}
      : { skipPermissionCheck: options.skipPermissionCheck }),
  });
  const info = hostFor(options.host);

  return {
    id: options.id ?? handle.name,
    directoryName: handle.name,
    fs,
    exec: options.exec ?? unimplementedExec(),
    process: {
      info: async () => {
        await Promise.resolve();

        return info;
      },
    },
    net: toAsync<"net">(refusedNet()),
    close: () => undefined,
  };
}

/**
 * Opens a previously persisted directory handle by `id`, verifying `"readwrite"` permission and throwing `ENOENT` or `EACCES` if missing or ungranted.
 */
export async function openStoredDirectorySession(
  id: string,
  options: Readonly<{
    host?: FsaHostOverrides;
    exec?: AsyncCapability<"exec">;
    requestPermission?: boolean;
    environment?: FsaEnvironment;
  }> = {},
): Promise<FsaProvider> {
  const restored = await restoreDirectoryMount(id, {
    mode: "readwrite",
    ...(options.requestPermission === undefined ? {} : { request: options.requestPermission }),
    ...(options.environment === undefined ? {} : { environment: options.environment }),
  });
  if (restored === undefined) {
    throw providerError("ENOENT", "openStoredDirectorySession", { path: id });
  }
  const permission = await verifyPermission(restored.record.handle, {
    mode: "readwrite",
    ...(options.requestPermission === undefined ? {} : { request: options.requestPermission }),
  });
  if (permission !== "granted") {
    throw providerError("EACCES", "openStoredDirectorySession", { path: id });
  }

  return createFsaProvider(restored.record.handle, {
    id,
    ...(options.host === undefined ? {} : { host: options.host }),
    ...(options.exec === undefined ? {} : { exec: options.exec }),
  });
}
