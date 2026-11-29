/**
 * Sessions: each one is its own IndexedDB database holding a file system, opened by any number of tabs at once with no leader. A registry database lists the sessions so a page can offer them after a reload. Overlapping transactions of one database are ordered by the browser; sessions are separate databases, so one session's writes never wait for another's.
 */
import { providerError } from "providers-contract/errors.ts";
import type { HostInfo } from "providers-contract/operations.ts";
import { toAsync } from "providers-contract/adapt.ts";
import { refusedNet } from "providers-contract/refused-net.ts";
import type { AsyncProvider } from "providers-contract/provider.ts";
import { createIdbFileSystem } from "./idb-fs.ts";
import type { Change, IdbFileSystem } from "./idb-fs.ts";
import { openStore } from "./store.ts";

const SESSION_PREFIX = "provider-idb:session:";
const REGISTRY = "provider-idb:registry";
const REGISTRY_STORE = "sessions";
const CHANNEL_PREFIX = "provider-idb:changes:";
const FIXED_ID = 1000;
const TOTAL_MEMORY = 8e9;
const FREE_MEMORY = 4e9;
const DEFAULT_CORES = 2;

/** What a session is in the registry. */
export interface SessionRecord {
  id: string;
  title: string;
  createdMs: number;
  updatedMs: number;
}

/** What the browser supplies; a test supplies its own. */
export interface IdbEnvironment {
  indexedDB: IDBFactory;
  /** The key range constructor of the same implementation. Default the global `IDBKeyRange`. */
  keyRange?: typeof IDBKeyRange;
  /** Makes a broadcast channel by name. Default the global `BroadcastChannel`. */
  channel?: (name: string) => BroadcastChannel;
}

/** What opening a session takes. */
export interface OpenOptions {
  /** The IndexedDB to use. Default the page's. */
  environment?: IdbEnvironment;
  /** The facts the host reports. Default a plausible Linux host whose home is `/home/user` and whose working directory is `/work`. */
  host?: Partial<HostInfo>;
}

/** A session open in this tab: the file system, the facts of the host and the way to end the connection. */
export interface IdbProvider extends AsyncProvider {
  readonly fs: IdbFileSystem;
  readonly id: string;
  /** Ends this connection: the data stays, other tabs are unaffected. */
  disconnect: () => void;
}

const environmentOf = (environment?: Readonly<IdbEnvironment>): Required<IdbEnvironment> => ({
  indexedDB: environment?.indexedDB ?? indexedDB,
  keyRange: environment?.keyRange ?? IDBKeyRange,
  channel: environment?.channel ?? ((name) => new BroadcastChannel(name)),
});

const hostFor = (overrides: Readonly<Partial<HostInfo>> | undefined): HostInfo => ({
  platform: "linux",
  arch: "x64",
  release: "6.1.0",
  hostname: "browser",
  homedir: "/home/user",
  tmpdir: "/tmp",
  username: "user",
  uid: FIXED_ID,
  gid: FIXED_ID,
  shell: "/bin/bash",
  background: false,
  network: false,
  cpuCount: DEFAULT_CORES,
  totalMemory: TOTAL_MEMORY,
  freeMemory: FREE_MEMORY,
  cwd: "/work",
  env: {},
  ...overrides,
});

const notProvided = (): never => {
  throw providerError("ENOSYS", "exec");
};

/** The registry database. */
async function openRegistry(factory: Readonly<IDBFactory>): Promise<IDBDatabase> {
  const request = factory.open(REGISTRY, 1);
  request.addEventListener("upgradeneeded", () => {
    request.result.createObjectStore(REGISTRY_STORE, { keyPath: "id" });
  });

  return new Promise((resolve, reject) => {
    request.addEventListener("success", () => {
      resolve(request.result);
    });
    request.addEventListener("error", () => {
      reject(request.error ?? new Error("the registry did not open"));
    });
  });
}

/** Whether a stored value is a session record. */
function isSessionRecord(value: unknown): value is SessionRecord {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof Reflect.get(value, "id") === "string" &&
    typeof Reflect.get(value, "createdMs") === "number"
  );
}

/** One request of the registry store, in its own transaction. */
async function registry(
  factory: Readonly<IDBFactory>,
  mode: IDBTransactionMode,
  work: (store: IDBObjectStore) => IDBRequest,
): Promise<unknown> {
  const db = await openRegistry(factory);
  try {
    const transaction = db.transaction(REGISTRY_STORE, mode);
    const request = work(transaction.objectStore(REGISTRY_STORE));

    return await new Promise<unknown>((resolve, reject) => {
      transaction.addEventListener("complete", () => {
        resolve(request.result);
      });
      transaction.addEventListener("error", () => {
        reject(transaction.error ?? new Error("the registry transaction failed"));
      });
    });
  } finally {
    db.close();
  }
}

/**
 * Opens the session `id` in this tab, creating it (and its registry entry) on first use. Any number of tabs may have the same session open and write to it at once.
 */
export async function openSession(
  id: string,
  options: Readonly<OpenOptions> = {},
): Promise<IdbProvider> {
  const { indexedDB: factory, keyRange, channel } = environmentOf(options.environment);
  const database = await openStore(factory, `${SESSION_PREFIX}${id}`);
  const now = Date.now();
  const known = await registry(factory, "readonly", (store) => store.get(id));
  if (!isSessionRecord(known)) {
    await registry(factory, "readwrite", (store) =>
      store.put({ id, title: id, createdMs: now, updatedMs: now } satisfies SessionRecord),
    );
  }
  const broadcast = channel(`${CHANNEL_PREFIX}${id}`);
  const fs = createIdbFileSystem({
    database,
    keyRange,
    announce: (change) => {
      broadcast.postMessage(change);
    },
    listen: (onChange) => {
      const handler = (event: MessageEvent<Change>): void => {
        onChange(event.data);
      };
      broadcast.addEventListener("message", handler);

      return () => {
        broadcast.removeEventListener("message", handler);
      };
    },
  });
  const info = hostFor(options.host);

  return {
    id,
    fs,
    exec: {
      run: notProvided,
      start: notProvided,
      read: notProvided,
      write: notProvided,
      signal: notProvided,
      release: notProvided,
    },
    process: { info: async () => Promise.resolve({ ...info, env: { ...info.env } }) },
    net: toAsync<"net">(refusedNet()),
    disconnect: () => {
      fs.disconnect();
      broadcast.close();
      database.close();
    },
  };
}

/** Every session in the registry, most recently created first. */
export async function listSessions(
  environment?: Readonly<IdbEnvironment>,
): Promise<SessionRecord[]> {
  const { indexedDB: factory } = environmentOf(environment);
  const all = await registry(factory, "readonly", (store) => store.getAll());

  return (Array.isArray(all) ? all.filter(isSessionRecord) : []).sort(
    (a, b) => b.createdMs - a.createdMs,
  );
}

/** Removes a session's data and its registry entry. Connections open elsewhere block the removal until they end. */
export async function deleteSession(
  id: string,
  environment?: Readonly<IdbEnvironment>,
): Promise<void> {
  const { indexedDB: factory } = environmentOf(environment);
  await new Promise<void>((resolve, reject) => {
    const request = factory.deleteDatabase(`${SESSION_PREFIX}${id}`);
    request.addEventListener("success", () => {
      resolve();
    });
    request.addEventListener("error", () => {
      reject(request.error ?? new Error("the session did not delete"));
    });
  });
  await registry(factory, "readwrite", (store) => store.delete(id));
}
