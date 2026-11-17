/**
 * The IndexedDB layout of one session's file system and the transaction every operation runs in. The browser orders the readwrite transactions of every tab that has the database open, so an operation that reads and then writes inside one transaction is atomic across tabs with no lock and no elected tab.
 */
import { providerError } from "providers-contract/errors.ts";

/** What a node is. */
export type NodeType = "file" | "directory" | "symlink";

/** A node's record. A file's bytes are in the `data` store under the same id. */
export interface NodeRecord {
  id: number;
  type: NodeType;
  /** Permission bits only: the kind is `type`. */
  mode: number;
  atimeMs: number;
  mtimeMs: number;
  ctimeMs: number;
  birthtimeMs: number;
  /** A file's length in bytes; zero for the other kinds. */
  size: number;
  /** A symlink's target text; empty for the other kinds. */
  target: string;
  /** The names a file has: more than one once it is linked; one for every other kind. */
  nlink: number;
}

/** The id of the root directory, created with the database. */
export const ROOT_ID = 1;

const NODES = "nodes";
const DATA = "data";
const ENTRIES = "entries";
const META = "meta";
const STORES = [NODES, DATA, ENTRIES, META];
const NEXT_ID_KEY = "next";
const DB_VERSION = 1;
const ROOT_MODE = 0o755;
/** The largest code unit: a name never sorts above `[id, HIGH]`. */
const HIGH = "￿";

/** The result of an IndexedDB request. */
async function resultOf(request: Readonly<IDBRequest>): Promise<unknown> {
  return new Promise((resolve, reject) => {
    request.addEventListener("success", () => {
      resolve(request.result);
    });
    request.addEventListener("error", () => {
      reject(request.error ?? new Error("IndexedDB request failed"));
    });
  });
}

/** Whether a stored value is a node record. */
function isNodeRecord(value: unknown): value is NodeRecord {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof Reflect.get(value, "id") === "number" &&
    typeof Reflect.get(value, "type") === "string"
  );
}

/** Whether a value is an open database. */
function isDatabase(value: unknown): value is IDBDatabase {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof Reflect.get(value, "transaction") === "function"
  );
}

/** Whether a stored value is a file's bytes. */
function isBytes(value: unknown): value is Uint8Array<ArrayBuffer> {
  return value instanceof Uint8Array;
}

/** Opens (creating it on first use) the database of one session. */
export async function openStore(
  indexedDB: Readonly<IDBFactory>,
  name: string,
): Promise<IDBDatabase> {
  const request = indexedDB.open(name, DB_VERSION);
  request.addEventListener("upgradeneeded", () => {
    const db = request.result;
    db.createObjectStore(NODES, { keyPath: "id" });
    db.createObjectStore(DATA);
    db.createObjectStore(ENTRIES);
    const meta = db.createObjectStore(META);
    const now = Date.now();
    const nodes = request.transaction?.objectStore(NODES);
    nodes?.put({
      id: ROOT_ID,
      type: "directory",
      mode: ROOT_MODE,
      atimeMs: now,
      mtimeMs: now,
      ctimeMs: now,
      birthtimeMs: now,
      size: 0,
      target: "",
      nlink: 1,
    } satisfies NodeRecord);
    meta.put(ROOT_ID + 1, NEXT_ID_KEY);
  });
  const opened = await resultOf(request);
  if (!isDatabase(opened)) throw providerError("EIO", "open");

  return opened;
}

/** The operations of one transaction over the four stores. */
export class Txn {
  private readonly transaction: IDBTransaction;

  private readonly keyRange: typeof IDBKeyRange;

  constructor(transaction: IDBTransaction, keyRange: typeof IDBKeyRange) {
    this.transaction = transaction;
    this.keyRange = keyRange;
  }

  async node(id: number): Promise<NodeRecord | undefined> {
    const record = await resultOf(this.transaction.objectStore(NODES).get(id));

    return isNodeRecord(record) ? record : undefined;
  }

  /** Every node of the file system. */
  async allNodes(): Promise<NodeRecord[]> {
    const records = await resultOf(this.transaction.objectStore(NODES).getAll());

    return Array.isArray(records) ? records.filter(isNodeRecord) : [];
  }

  putNode(record: Readonly<NodeRecord>): void {
    this.transaction.objectStore(NODES).put({ ...record });
  }

  deleteNode(id: number): void {
    this.transaction.objectStore(NODES).delete(id);
    this.transaction.objectStore(DATA).delete(id);
  }

  async data(id: number): Promise<Uint8Array<ArrayBuffer>> {
    const bytes = await resultOf(this.transaction.objectStore(DATA).get(id));

    return isBytes(bytes) ? bytes : new Uint8Array(0);
  }

  putData(id: number, bytes: Uint8Array): void {
    this.transaction.objectStore(DATA).put(bytes, id);
  }

  /** The id the directory `dir` holds under `name`, if any. */
  async child(dir: number, name: string): Promise<number | undefined> {
    const id = await resultOf(this.transaction.objectStore(ENTRIES).get([dir, name]));

    return typeof id === "number" ? id : undefined;
  }

  /** Every entry of the directory `dir`, by name. */
  async children(dir: number): Promise<{ name: string; id: number }[]> {
    const range = this.keyRange.bound([dir], [dir, HIGH]);
    const store = this.transaction.objectStore(ENTRIES);
    const [keys, ids] = await Promise.all([
      resultOf(store.getAllKeys(range)),
      resultOf(store.getAll(range)),
    ]);
    if (!Array.isArray(keys) || !Array.isArray(ids)) return [];

    return keys.map((key: unknown, index: number) => ({
      name: String(Array.isArray(key) ? key[1] : ""),
      id: Number(ids[index]),
    }));
  }

  link(dir: number, name: string, id: number): void {
    this.transaction.objectStore(ENTRIES).put(id, [dir, name]);
  }

  unlink(dir: number, name: string): void {
    this.transaction.objectStore(ENTRIES).delete([dir, name]);
  }

  /** A fresh node id; the counter lives in the database, so no two tabs hand out the same one. */
  async newId(): Promise<number> {
    const meta = this.transaction.objectStore(META);
    const next = await resultOf(meta.get(NEXT_ID_KEY));
    const id = typeof next === "number" ? next : ROOT_ID + 1;
    meta.put(id + 1, NEXT_ID_KEY);

    return id;
  }
}

/**
 * Runs `work` in one transaction over every store. A `ProviderError` (or any failure) aborts the transaction, so the operation changes nothing; success commits all of it at once.
 */
export async function inTransaction<T>(
  db: IDBDatabase,
  mode: IDBTransactionMode,
  keyRange: typeof IDBKeyRange,
  work: (txn: Txn) => Promise<T>,
): Promise<T> {
  const transaction = db.transaction(STORES, mode);
  const finished = new Promise<void>((resolve, reject) => {
    transaction.addEventListener("complete", () => {
      resolve();
    });
    transaction.addEventListener("abort", () => {
      reject(transaction.error ?? providerError("EIO", "transaction"));
    });
  });
  let result: T;
  try {
    result = await work(new Txn(transaction, keyRange));
  } catch (error) {
    try {
      transaction.abort();
    } catch {
      // The transaction has already ended: nothing is left to undo.
    }
    await finished.catch(() => undefined);
    throw error;
  }
  await finished;

  return result;
}
