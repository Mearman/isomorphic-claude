/**
 * IndexedDB store persisting granted `FileSystemDirectoryHandle` references across reloads and re-verifying `readwrite` permission.
 */
import { providerError } from "providers-contract/errors.ts";
import {
  isFsaDirectoryHandle,
  verifyPermission,
  type FsaDirectoryHandle,
  type FsaEnvironment,
  type FsaPermissionMode,
  type FsaPermissionState,
} from "./fsa-handles.ts";

const DB_NAME = "provider-fsa-handles";
const DB_VERSION = 1;
const STORE_NAME = "handles";

/** Persisted directory handle metadata stored in IndexedDB. */
export interface StoredDirectoryRecord {
  readonly id: string;
  readonly name: string;
  readonly handle: FsaDirectoryHandle;
  readonly savedAt: number;
}

/** Result of loading a persisted directory handle and checking its current permission state. */
export interface RestoredDirectoryMount {
  readonly record: StoredDirectoryRecord;
  readonly permission: FsaPermissionState;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseStoredRecord(
  value: unknown,
  environment?: Readonly<FsaEnvironment>,
): StoredDirectoryRecord | undefined {
  if (
    !isRecord(value) ||
    typeof value["id"] !== "string" ||
    typeof value["name"] !== "string" ||
    typeof value["savedAt"] !== "number"
  ) {
    return undefined;
  }
  const handleCandidate =
    environment?.handleCodec === undefined
      ? value["handle"]
      : environment.handleCodec.decode(value["handle"]);
  if (!isFsaDirectoryHandle(handleCandidate)) {
    return undefined;
  }

  return {
    id: value["id"],
    name: value["name"],
    handle: handleCandidate,
    savedAt: value["savedAt"],
  };
}

function isIdbFactory(value: unknown): value is IDBFactory {
  return (
    typeof value === "object" && value !== null && typeof Reflect.get(value, "open") === "function"
  );
}

function resolveIdb(environment?: Readonly<FsaEnvironment>): IDBFactory {
  if (environment?.indexedDB !== undefined) return environment.indexedDB;
  const globalFactory: unknown = Reflect.get(globalThis, "indexedDB");
  if (!isIdbFactory(globalFactory)) {
    throw providerError("ENOSYS", "indexedDB");
  }

  return globalFactory;
}

async function openHandleDb(environment?: Readonly<FsaEnvironment>): Promise<IDBDatabase> {
  const idb = resolveIdb(environment);

  return new Promise((resolve, reject) => {
    const request = idb.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "id" });
      }
    };
    request.onsuccess = () => {
      resolve(request.result);
    };
    request.onerror = () => {
      reject(request.error ?? new Error("failed to open FSA handle store"));
    };
  });
}

interface RequestBox extends EventTarget {
  readonly result: unknown;
}

async function runTransaction(
  environment: Readonly<FsaEnvironment> | undefined,
  mode: IDBTransactionMode,
  task: (store: IDBObjectStore) => RequestBox,
): Promise<unknown> {
  const db = await openHandleDb(environment);
  try {
    return await new Promise<unknown>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, mode);
      const store = tx.objectStore(STORE_NAME);
      const req = task(store);
      let settled = false;
      tx.oncomplete = () => {
        if (!settled) {
          settled = true;
          resolve(req.result);
        }
      };
      req.addEventListener("success", () => {
        if (mode === "readonly" && !settled) {
          settled = true;
          resolve(req.result);
        }
      });
      tx.onerror = () => {
        if (!settled) {
          settled = true;
          reject(tx.error ?? new Error("FSA handle transaction failed"));
        }
      };
      tx.onabort = () => {
        if (!settled) {
          settled = true;
          reject(tx.error ?? new Error("FSA handle transaction aborted"));
        }
      };
    });
  } finally {
    db.close();
  }
}

/** Saves a granted `FileSystemDirectoryHandle` under `id` in IndexedDB. */
export async function saveDirectoryHandle(
  id: string,
  handle: Readonly<FsaDirectoryHandle>,
  environment?: Readonly<FsaEnvironment>,
): Promise<StoredDirectoryRecord> {
  const savedAt = Date.now();
  const stored = {
    id,
    name: handle.name,
    handle:
      environment?.handleCodec === undefined ? handle : environment.handleCodec.encode(handle),
    savedAt,
  };
  await runTransaction(environment, "readwrite", (store) => store.put(stored));

  return { id, name: handle.name, handle, savedAt };
}

/** Loads a previously saved directory handle by `id`, or `undefined` when absent. */
export async function loadDirectoryHandle(
  id: string,
  environment?: Readonly<FsaEnvironment>,
): Promise<StoredDirectoryRecord | undefined> {
  const raw = await runTransaction(environment, "readonly", (store) => store.get(id));

  return parseStoredRecord(raw, environment);
}

/** Lists all persisted directory handle records sorted by id. */
export async function listDirectoryHandles(
  environment?: Readonly<FsaEnvironment>,
): Promise<StoredDirectoryRecord[]> {
  const raw: unknown = await runTransaction(environment, "readonly", (store) => store.getAll());
  if (!Array.isArray(raw)) return [];

  return raw
    .flatMap((entry) => {
      const parsed = parseStoredRecord(entry, environment);

      return parsed === undefined ? [] : [parsed];
    })
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Removes a saved directory handle from IndexedDB. */
export async function removeDirectoryHandle(
  id: string,
  environment?: Readonly<FsaEnvironment>,
): Promise<void> {
  await runTransaction(environment, "readwrite", (store) => store.delete(id));
}

/**
 * Loads a persisted directory handle and checks (or, when `request` is true from a user gesture, requests) `readwrite` permission.
 */
export async function restoreDirectoryMount(
  id: string,
  options: Readonly<{
    mode?: FsaPermissionMode;
    request?: boolean;
    environment?: FsaEnvironment;
  }> = {},
): Promise<RestoredDirectoryMount | undefined> {
  const record = await loadDirectoryHandle(id, options.environment);
  if (record === undefined) return undefined;
  const permission = await verifyPermission(record.handle, {
    ...(options.mode === undefined ? {} : { mode: options.mode }),
    ...(options.request === undefined ? {} : { request: options.request }),
  });

  return { record, permission };
}
