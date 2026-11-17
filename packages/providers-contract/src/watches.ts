/**
 * The bookkeeping every provider of the polled watch shares: which watches are open, what path each covers, and for each a bounded list of the changes since it started, read by cursor and never waited for. A provider delivers the changes it learns of (its own writes, another connection's, the host's) and answers `watch`, `changes` and `unwatch` from this table. This module has no dependencies.
 */
import { providerError } from "./errors.ts";

/** What happened to a path: `rename` when an entry was created, removed or moved, `change` when an existing entry's data or metadata changed. An operation that does both, such as writing a new file, reports both. */
export type WatchEvent = "change" | "rename";

/** One change a watch reports. */
export interface WatchedChange {
  event: WatchEvent;
  /** The absolute path of the entry. */
  path: string;
}

/** What a read of a watch returns. */
export interface WatchRead {
  changes: WatchedChange[];
  /** Where the watch is now: pass it to the next read. */
  cursor: number;
  /** How many changes between the request's cursor and the first one returned were lost because more than the bound had gathered unread. */
  dropped: number;
}

/** The most unread changes one watch keeps; the oldest are dropped past it and counted. */
export const MAX_UNREAD_CHANGES = 10_000;

/** One open watch. */
interface Watch {
  readonly path: string;
  readonly recursive: boolean;
  /** The changes still held, and the count of every change the watch has seen before the first of them. */
  changes: WatchedChange[];
  before: number;
}

/** Whether `path` is the watched path, or below it when the watch is recursive, or directly in it when the watched path is a directory (a non-recursive watch reports its entries). */
function covers(watched: Readonly<Watch>, path: string): boolean {
  if (path === watched.path) return true;
  const prefix = watched.path === "/" ? "/" : `${watched.path}/`;
  if (!path.startsWith(prefix)) return false;

  return watched.recursive || !path.slice(prefix.length).includes("/");
}

/** The open watches of one provider. */
export class Watches {
  private readonly open = new Map<string, Watch>();

  private counter = 0;

  /** The watches that are open. */
  get size(): number {
    return this.open.size;
  }

  /** Opens a watch on `path`; its id is opaque. */
  start(path: string, recursive: boolean): string {
    this.counter += 1;
    const id = `w${String(this.counter)}`;
    this.open.set(id, { path, recursive, changes: [], before: 0 });

    return id;
  }

  /** Tells every open watch that covers `path` about the change. */
  deliver(event: WatchEvent, path: string): void {
    for (const watched of this.open.values()) {
      if (!covers(watched, path)) continue;
      watched.changes.push({ event, path });
      if (watched.changes.length > MAX_UNREAD_CHANGES) {
        watched.changes.splice(0, watched.changes.length - MAX_UNREAD_CHANGES);
        watched.before += 1;
      }
    }
  }

  /**
   * The changes of watch `id` since `cursor` (a cursor is the count of changes the watch had seen when it was read), and the cursor to read from next. Reading the same cursor again returns the same changes until they are dropped; a read frees what precedes its cursor.
   * @throws ProviderError - ESRCH for a watch that is not open; EINVAL for a cursor ahead of the watch.
   */
  read(id: string, cursor: number): WatchRead {
    const watched = this.open.get(id);
    if (watched === undefined) throw providerError("ESRCH", "watch");
    const total = watched.before + watched.changes.length;
    if (cursor > total) throw providerError("EINVAL", "watch");
    const first = Math.max(cursor, watched.before);
    watched.changes.splice(0, Math.max(0, Math.min(first, total) - watched.before));
    watched.before = Math.max(watched.before, Math.min(first, total));

    return {
      changes: watched.changes.map((change) => ({ ...change })),
      cursor: total,
      dropped: first - cursor,
    };
  }

  /**
   * Closes a watch.
   * @throws ProviderError - ESRCH for a watch that is not open.
   */
  end(id: string): void {
    if (!this.open.delete(id)) throw providerError("ESRCH", "unwatch");
  }

  /** Closes every watch. */
  endAll(): void {
    this.open.clear();
  }
}
