/**
 * The in-memory provider: a file system tree in memory and the facts of a fixed, plausible Linux host. It is natively sync, so it offers both forms the contract names.
 */
import { toAsync } from "providers-contract/adapt.ts";
import { refusedNet } from "providers-contract/refused-net.ts";
import type { HostInfo } from "providers-contract/operations.ts";
import type { AsyncProvider, SyncProvider } from "providers-contract/provider.ts";
import { createMemoryExec } from "./exec/memory-exec.ts";
import { createMemoryFileSystem } from "./memory-fs.ts";
import type { MemoryFileSystem } from "./memory-fs.ts";

const FIXED_ID = 1000;
const TOTAL_MEMORY = 8e9;
const FREE_MEMORY = 4e9;
const DEFAULT_CORES = 2;

/** What a memory provider starts with. */
export interface MemoryProviderOptions {
  /** Files created before the first call, by absolute path. */
  files?: Readonly<Record<string, string | Uint8Array>>;
  /** Where a new process starts. Default `/work`. */
  cwd?: string;
  /** The environment a new process starts with. */
  env?: Readonly<Record<string, string>>;
  /** The home directory the host reports. Default `/home/user`. */
  homedir?: string;
  /** The processor count the host reports. Default two. */
  cpuCount?: number;
}

/** A memory provider in both forms, with the extras only it has. */
export interface MemoryProvider {
  readonly sync: SyncProvider;
  readonly async: AsyncProvider;
  readonly fs: MemoryFileSystem;
}

/** A new in-memory provider. */
export function createMemoryProvider(
  options: Readonly<MemoryProviderOptions> = {},
): MemoryProvider {
  const fs = createMemoryFileSystem();
  const cwd = options.cwd ?? "/work";
  fs.mkdir({ path: cwd, recursive: true });
  fs.mkdir({ path: "/tmp", recursive: true });
  if (options.files !== undefined) fs.seed(options.files);
  const info: HostInfo = {
    platform: "linux",
    arch: "x64",
    release: "6.1.0",
    hostname: "browser",
    homedir: options.homedir ?? "/home/user",
    tmpdir: "/tmp",
    username: "user",
    uid: FIXED_ID,
    gid: FIXED_ID,
    shell: "/bin/bash",
    background: false,
    network: false,
    cpuCount: options.cpuCount ?? DEFAULT_CORES,
    totalMemory: TOTAL_MEMORY,
    freeMemory: FREE_MEMORY,
    cwd,
    env: { ...options.env },
  };
  const sync: SyncProvider = {
    fs,
    exec: createMemoryExec(fs),
    process: { info: () => ({ ...info, env: { ...info.env } }) },
    net: refusedNet(),
  };

  return {
    sync,
    async: {
      fs: toAsync<"fs">(sync.fs),
      exec: toAsync<"exec">(sync.exec),
      process: toAsync<"process">(sync.process),
      net: toAsync<"net">(sync.net),
    },
    fs,
  };
}
