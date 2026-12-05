/**
 * Session lifecycle and `AsyncProvider` factory backed by Origin Private File System directories.
 */
import { toAsync } from "providers-contract/adapt.ts";
import { providerError } from "providers-contract/errors.ts";
import type { HostInfo } from "providers-contract/operations.ts";
import type { AsyncCapability, AsyncProvider } from "providers-contract/provider.ts";
import { refusedNet } from "providers-contract/refused-net.ts";
import {
  createOpfsBlobStore,
  createSessionLock,
  ensureDirectory,
  findDirectory,
  getOpfsRoot,
  openBroadcastChannel,
  type OpfsAccessPreference,
  type OpfsEnvironment,
} from "./opfs-backend.ts";
import { createOpfsFileSystem, type OpfsFileSystem } from "./opfs-fs.ts";

const OPFS_NAMESPACE = "provider-opfs";
const SESSIONS_DIR = "sessions";
const REGISTRY_FILE = "registry.json";
const LOCK_REGISTRY = "provider-opfs:registry";
const LOCK_SESSION_PREFIX = "provider-opfs:session:";
const CHANNEL_PREFIX = "provider-opfs:changes:";
const DEFAULT_CPU_COUNT = 4;
const BYTES_PER_KIBIBYTE = 1024;
const GIB_COUNT_TOTAL = 4;
const GIB_COUNT_FREE = 2;
const BYTES_PER_GIB = BYTES_PER_KIBIBYTE * BYTES_PER_KIBIBYTE * BYTES_PER_KIBIBYTE;
const DEFAULT_TOTAL_MEMORY = GIB_COUNT_TOTAL * BYTES_PER_GIB;
const DEFAULT_FREE_MEMORY = GIB_COUNT_FREE * BYTES_PER_GIB;
const DEFAULT_OWNER_ID = 1000;

/** Overrides for the synthetic host identity reported by `provider.process.info`. */
export type OpfsHostOverrides = Partial<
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

/** Options for opening an OPFS session provider. */
export interface OpenOpfsSessionOptions {
  readonly host?: OpfsHostOverrides;
  readonly environment?: OpfsEnvironment;
  readonly preference?: OpfsAccessPreference;
}

/** An OPFS-backed `AsyncProvider` whose `fs` also exposes live change events and active access mode. */
export interface OpfsProvider extends AsyncProvider {
  readonly id: string;
  readonly fs: OpfsFileSystem;
  readonly close: () => void;
}

function encodeSessionKey(id: string): string {
  const encoded = encodeURIComponent(id);
  if (encoded === "" || encoded === "." || encoded === "..") {
    return encoded === "" ? "_empty" : encoded.replaceAll(".", "%2E");
  }

  return encoded;
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function defaultCpuCount(): number {
  const nav: unknown = Reflect.get(globalThis, "navigator");
  if (typeof nav === "object" && nav !== null) {
    const count: unknown = Reflect.get(nav, "hardwareConcurrency");
    if (typeof count === "number" && Number.isInteger(count) && count > 0) return count;
  }

  return DEFAULT_CPU_COUNT;
}

function hostFor(overrides?: Readonly<OpfsHostOverrides>): HostInfo {
  return {
    platform: overrides?.platform ?? "browser",
    arch: overrides?.arch ?? "wasm32",
    release: overrides?.release ?? "1.0.0",
    hostname: overrides?.hostname ?? "browser",
    homedir: overrides?.homedir ?? "/home/user",
    tmpdir: overrides?.tmpdir ?? "/tmp",
    username: overrides?.username ?? "user",
    uid: overrides?.uid ?? DEFAULT_OWNER_ID,
    gid: overrides?.gid ?? DEFAULT_OWNER_ID,
    shell: overrides?.shell ?? "/bin/sh",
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

async function readRegistryIds(
  environment?: Readonly<OpfsEnvironment>,
): Promise<{ readonly ids: readonly string[]; readonly rootFound: boolean }> {
  const root = await getOpfsRoot(environment);
  const nsDir = await findDirectory(root, [OPFS_NAMESPACE]);
  if (nsDir === undefined) return { ids: [], rootFound: false };
  const store = createOpfsBlobStore(nsDir, {
    ...(environment === undefined ? {} : { environment }),
  });
  const bytes = await store.readAll(REGISTRY_FILE);
  if (bytes === undefined) return { ids: [], rootFound: true };
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));

    return { ids: isStringArray(parsed) ? parsed : [], rootFound: true };
  } catch {
    return { ids: [], rootFound: true };
  }
}

async function writeRegistryIds(
  ids: readonly string[],
  environment?: Readonly<OpfsEnvironment>,
): Promise<void> {
  const root = await getOpfsRoot(environment);
  const nsDir = await ensureDirectory(root, [OPFS_NAMESPACE]);
  const store = createOpfsBlobStore(nsDir, {
    ...(environment === undefined ? {} : { environment }),
  });
  const sorted = [...new Set(ids)].sort();
  await store.writeAll(REGISTRY_FILE, new TextEncoder().encode(JSON.stringify(sorted)));
}

/** Opens (or creates) an OPFS-backed session provider identified by `id`. */
export async function openSession(
  id: string,
  options: Readonly<OpenOpfsSessionOptions> = {},
): Promise<OpfsProvider> {
  const environment = options.environment;
  const root = await getOpfsRoot(environment);
  const sessionKey = encodeSessionKey(id);
  const sessionDir = await ensureDirectory(root, [OPFS_NAMESPACE, SESSIONS_DIR, sessionKey]);
  const registryLock = createSessionLock(LOCK_REGISTRY, environment);
  await registryLock.run(async () => {
    const { ids } = await readRegistryIds(environment);
    if (!ids.includes(id)) {
      await writeRegistryIds([...ids, id], environment);
    }
  });

  const channel = openBroadcastChannel(`${CHANNEL_PREFIX}${id}`, environment);
  const fs = await createOpfsFileSystem({
    sessionId: id,
    sessionDir,
    lock: createSessionLock(`${LOCK_SESSION_PREFIX}${id}`, environment),
    ...(channel === undefined ? {} : { channel }),
    ...(options.preference === undefined ? {} : { preference: options.preference }),
    ...(environment === undefined ? {} : { environment }),
  });
  const info = hostFor(options.host);

  return {
    id,
    fs,
    exec: unimplementedExec(),
    process: {
      info: async () => {
        await Promise.resolve();

        return info;
      },
    },
    net: toAsync<"net">(refusedNet()),
    close: () => {
      fs.closeChannel();
    },
  };
}

/** Lists all registered OPFS session identifiers sorted lexicographically. */
export async function listSessions(environment?: Readonly<OpfsEnvironment>): Promise<string[]> {
  const lock = createSessionLock(LOCK_REGISTRY, environment);

  return lock.run(async () => {
    const { ids } = await readRegistryIds(environment);

    return [...ids].sort();
  });
}

/** Removes an OPFS session's directory tree and registry entry. */
export async function deleteSession(
  id: string,
  environment?: Readonly<OpfsEnvironment>,
): Promise<void> {
  const lock = createSessionLock(LOCK_REGISTRY, environment);
  await lock.run(async () => {
    const { ids, rootFound } = await readRegistryIds(environment);
    if (!rootFound) return;
    const root = await getOpfsRoot(environment);
    const sessionsDir = await findDirectory(root, [OPFS_NAMESPACE, SESSIONS_DIR]);
    if (sessionsDir !== undefined) {
      try {
        await sessionsDir.removeEntry(encodeSessionKey(id), { recursive: true });
      } catch (error) {
        if (!(
          typeof error === "object" &&
          error !== null &&
          Reflect.get(error, "name") === "NotFoundError"
        )) {
          throw error;
        }
      }
    }
    const remaining = ids.filter((entry) => entry !== id);
    await writeRegistryIds(remaining, environment);
  });
}
