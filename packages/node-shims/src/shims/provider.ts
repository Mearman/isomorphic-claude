/**
 * The provider the shims run against: what backs `fs`, `child_process` and `os`. The host page may put one on `globalThis.__PROVIDER` before the bundle loads (a remote provider, say); without one the first use creates the in-memory provider, seeded from `globalThis.__VFS` and started in the working directory of `globalThis.__PROCESS_INIT`.
 */
import type { HostInfo } from "providers-contract/operations.ts";
import type { AsyncProvider, SyncProvider } from "providers-contract/provider.ts";
import { createMemoryProvider } from "provider-memory/memory-provider.ts";

/** A provider in the two forms the shims use, and the dump only a provider that holds its files in memory can give. */
export interface InstalledProvider {
  readonly sync: SyncProvider;
  readonly async: AsyncProvider;
  /** Every file the provider holds, by absolute path, when it holds them in this realm. */
  readonly dump?: () => Record<string, Uint8Array>;
}

declare global {
  /** The provider the host page chose, if it chose one. */
  var __PROVIDER: InstalledProvider | undefined;
  /** The files the host page seeds the default provider with, by absolute path. */
  var __VFS: Record<string, string | Uint8Array> | undefined;
  /** Returns every file of the default provider by absolute path; installed when it is created. */
  var __VFS_DUMP: (() => Record<string, Uint8Array>) | undefined;
}

let installed: InstalledProvider | undefined;

/** The environment of the host page's process, without the variables it left unset. */
function definedEnvironment(): Record<string, string> {
  const env = globalThis.__PROCESS_INIT?.env ?? {};

  return Object.fromEntries(
    Object.entries(env).flatMap(([name, value]) => (value === undefined ? [] : [[name, value]])),
  );
}

/** The in-memory provider the host page's settings describe. */
function createDefaultProvider(): InstalledProvider {
  const memory = createMemoryProvider({
    ...(globalThis.__VFS === undefined ? {} : { files: globalThis.__VFS }),
    ...(globalThis.__PROCESS_INIT?.cwd === undefined ? {} : { cwd: globalThis.__PROCESS_INIT.cwd }),
    env: definedEnvironment(),
    ...(navigator.hardwareConcurrency > 0 ? { cpuCount: navigator.hardwareConcurrency } : {}),
  });

  return { sync: memory.sync, async: memory.async, dump: memory.fs.dump };
}

/** Makes `provider` the one the shims use. */
export function installProvider(provider: InstalledProvider): void {
  installed = provider;
}

/** The provider the shims use, created on first use. */
export function currentProvider(): InstalledProvider {
  installed ??= globalThis.__PROVIDER ?? createDefaultProvider();

  return installed;
}

const infos = new WeakMap<object, HostInfo>();

/** The facts of the host the provider serves, asked of it once for each provider. */
export function hostInfo(): HostInfo {
  const provider = currentProvider();
  const known = infos.get(provider);
  if (known !== undefined) return known;
  const fresh = provider.sync.process.info({});
  infos.set(provider, fresh);

  return fresh;
}
