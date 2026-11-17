/**
 * The provider backed by this machine: the file system of the process, confined to a root, and its programs.
 */
import { mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { toAsync } from "providers-contract/adapt.ts";
import type { HostInfo } from "providers-contract/operations.ts";
import type { AsyncProvider, SyncProvider } from "providers-contract/provider.ts";
import { confineTo } from "./confine.ts";
import { createNodeExec } from "./node-exec.ts";
import type { NodeExec } from "./node-exec.ts";
import { createNodeFileSystem } from "./node-fs.ts";

/** What a node provider is configured with. */
export interface NodeProviderOptions {
  /** The directory the file operations are confined to. It must exist. */
  root: string;
  /** Whether programs may be run. Default false: running programs is the larger grant. */
  allowExec?: boolean;
  /** Where a new process starts. Default the root. */
  cwd?: string;
  /** The most background processes, running or finished and not yet released, at once. Default `DEFAULT_MAX_PROCESSES`. */
  maxProcesses?: number;
}

/** A node provider in both forms. */
export interface NodeProvider {
  readonly sync: SyncProvider;
  readonly async: AsyncProvider;
  /** Kills every process the provider started that still runs, forgets them all and closes every watch. Call it when the provider's client is gone: nothing else ends a background process or a watch. */
  endConnection: () => void;
}

/** The environment of this process without the variables it left unset. */
function environment(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).flatMap(([name, value]) =>
      value === undefined ? [] : [[name, value]],
    ),
  );
}

/** The facts of this machine as the contract names them, except that the home and temporary directories are inside the root, the only place the client may write. */
function hostInfo(home: string, temporary: string, cwd: string): HostInfo {
  const user = os.userInfo();

  return {
    platform: os.platform(),
    arch: os.arch(),
    release: os.release(),
    hostname: os.hostname(),
    homedir: home,
    tmpdir: temporary,
    username: user.username,
    uid: user.uid,
    gid: user.gid,
    shell: user.shell ?? "/bin/sh",
    background: true,
    cpuCount: os.availableParallelism(),
    totalMemory: os.totalmem(),
    freeMemory: os.freemem(),
    cwd,
    env: environment(),
  };
}

/** A provider for this machine, confined to `options.root`. */
export function createNodeProvider(options: Readonly<NodeProviderOptions>): NodeProvider {
  const confinement = confineTo(options.root);
  const cwd = options.cwd ?? confinement.root;
  const temporary = path.join(confinement.root, ".tmp");
  mkdirSync(temporary, { recursive: true });
  const refused = (): never => {
    throw new Error("programs are not allowed: the provider was created without allowExec");
  };
  const execution: NodeExec =
    options.allowExec === true
      ? createNodeExec(confinement, options.maxProcesses)
      : {
          exec: {
            run: refused,
            start: refused,
            read: refused,
            write: refused,
            signal: refused,
            release: refused,
          },
          endAll: () => undefined,
        };
  const files = createNodeFileSystem(confinement);
  const sync: SyncProvider = {
    fs: files.fs,
    exec: execution.exec,
    process: { info: () => hostInfo(confinement.root, temporary, cwd) },
  };

  return {
    sync,
    async: {
      fs: toAsync<"fs">(sync.fs),
      exec: toAsync<"exec">(sync.exec),
      process: toAsync<"process">(sync.process),
    },
    endConnection: () => {
      execution.endAll();
      files.endWatches();
    },
  };
}
