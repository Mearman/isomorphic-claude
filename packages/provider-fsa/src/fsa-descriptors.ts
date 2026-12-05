/**
 * Open file descriptor state and POSIX orphan descriptor buffering for `provider-fsa`.
 */
import { isProviderError, providerError } from "providers-contract/errors.ts";
import type { StatData } from "providers-contract/operations.ts";
import type { RequestOf } from "providers-contract/provider.ts";
import type { WatchEvent } from "providers-contract/watches.ts";
import { ownedBytes, type FsaDirectoryHandle, type FsaFileHandle } from "./fsa-handles.ts";
import {
  locateDiskEntry,
  readHandleBytes,
  readHandleRange,
  truncateHandleBytes,
  writeHandleRange,
  type DiskEntry,
} from "./fsa-io.ts";
import { buildStatData, DEFAULT_FILE_MODE, type FsaOverlay } from "./fsa-overlay.ts";

const FIRST_DESCRIPTOR = 3;

/** Whether `error` is a `ProviderError` whose POSIX code matches `code`. */
export function isCodeError(error: unknown, code: string): boolean {
  return isProviderError(error) && error.data.code === code;
}

interface OpenAccess {
  readonly readable: boolean;
  readonly writable: boolean;
  readonly append: boolean;
  readonly create: boolean;
  readonly truncate: boolean;
  readonly exclusive: boolean;
}

function accessOfFlags(flags: RequestOf<"fs", "open">["flags"]): OpenAccess {
  const plus = flags.includes("+");

  return {
    readable: flags.startsWith("r") || plus,
    writable: !flags.startsWith("r") || plus,
    append: flags.startsWith("a"),
    create: !flags.startsWith("r"),
    truncate: flags.startsWith("w"),
    exclusive: flags.includes("x"),
  };
}

function resizeBytes(data: Uint8Array, length: number): Uint8Array<ArrayBuffer> {
  const next = new Uint8Array(length);
  next.set(data.subarray(0, length));

  return next;
}

/** Mutable descriptor entry supporting both live backing files and unlinked orphan buffers. */
export interface FsaOpenDescriptor {
  readonly ino: number;
  readonly logicalPath: string;
  backingPath: string;
  readonly type: "file" | "directory";
  position: number;
  readonly readable: boolean;
  readonly writable: boolean;
  readonly append: boolean;
  orphanData?: Uint8Array<ArrayBuffer>;
  orphanMode?: number;
  orphanTimes?: {
    atimeMs: number;
    mtimeMs: number;
    ctimeMs: number;
    birthtimeMs: number;
  };
}

/** Manages open file descriptors (`open`, `close`, `read`, `write`, `fstat`, `ftruncate`) on top of an `FsaDirectoryHandle` and overlay. */
export class FsaDescriptorTable {
  private readonly table = new Map<number, FsaOpenDescriptor>();

  private nextFd = FIRST_DESCRIPTOR;

  private readonly rootHandle: Readonly<FsaDirectoryHandle>;

  private readonly overlay: FsaOverlay;

  constructor(rootHandle: Readonly<FsaDirectoryHandle>, overlay: FsaOverlay) {
    this.rootHandle = rootHandle;
    this.overlay = overlay;
  }

  private require(fd: number, syscall: string): FsaOpenDescriptor {
    const entry = this.table.get(fd);
    if (entry === undefined) throw providerError("EBADF", syscall, { path: String(fd) });

    return entry;
  }

  retargetBacking(oldBacking: string, nextBacking: string): void {
    for (const entry of this.table.values()) {
      if (entry.backingPath === oldBacking) entry.backingPath = nextBacking;
    }
  }

  retargetPrefix(oldPrefix: string, newPrefix: string): void {
    const prefix = oldPrefix === "/" ? "/" : `${oldPrefix}/`;
    for (const entry of this.table.values()) {
      if (entry.backingPath === oldPrefix) {
        entry.backingPath = newPrefix;
      } else if (entry.backingPath.startsWith(prefix)) {
        const suffix = entry.backingPath.slice(oldPrefix === "/" ? 1 : oldPrefix.length);
        entry.backingPath = newPrefix === "/" ? suffix : `${newPrefix}${suffix}`;
      }
    }
  }

  async snapshotOrphans(
    backingPath: string,
    fileHandle: Readonly<FsaFileHandle>,
    statFor: (
      logicalPath: string,
      backing: string,
      syscall: string,
    ) => Promise<{
      readonly mode: number;
      readonly atimeMs: number;
      readonly mtimeMs: number;
      readonly ctimeMs: number;
      readonly birthtimeMs: number;
    }>,
  ): Promise<void> {
    const victims = [...this.table.values()].filter(
      (entry) =>
        entry.type === "file" &&
        entry.orphanData === undefined &&
        entry.backingPath === backingPath,
    );
    if (victims.length === 0) return;
    const [data, fileStat] = await Promise.all([
      readHandleBytes(fileHandle),
      statFor(backingPath, backingPath, "unlink"),
    ]);
    for (const victim of victims) {
      victim.orphanData = ownedBytes(data);
      victim.orphanMode = fileStat.mode;
      victim.orphanTimes = {
        atimeMs: fileStat.atimeMs,
        mtimeMs: fileStat.mtimeMs,
        ctimeMs: fileStat.ctimeMs,
        birthtimeMs: fileStat.birthtimeMs,
      };
    }
  }

  async open(
    params: Readonly<{
      path: string;
      flags: RequestOf<"fs", "open">["flags"];
      mode: number | undefined;
      ensurePermission: (perm: "read" | "readwrite", syscall: string, p: string) => Promise<void>;
      upsertFile: (
        opts: Readonly<{
          path: string;
          data: Uint8Array;
          flag: "w" | "a" | "wx";
          mode: number;
        }>,
      ) => Promise<readonly (readonly [WatchEvent, string])[]>;
      emitChanges: (events: readonly (readonly [WatchEvent, string])[]) => void;
    }>,
  ): Promise<number> {
    const { path, flags, mode, ensurePermission, upsertFile, emitChanges } = params;
    const access = accessOfFlags(flags);
    await ensurePermission(access.writable || access.create ? "readwrite" : "read", "open", path);
    let resolved: ReturnType<FsaOverlay["resolve"]> | undefined;
    let existingEntry: DiskEntry | undefined;
    try {
      resolved = this.overlay.resolve(path, { follow: true, syscall: "open" });
      if (resolved.kind === "entry") {
        existingEntry = await locateDiskEntry(this.rootHandle, resolved.backingPath, "open");
      }
    } catch (error) {
      if (!access.create || !isCodeError(error, "ENOENT")) throw error;
    }
    if (existingEntry !== undefined && access.exclusive && access.create) {
      throw providerError("EEXIST", "open", { path });
    }
    if (existingEntry === undefined) {
      const events = await upsertFile({
        path,
        data: new Uint8Array(0),
        flag: "w",
        mode: mode ?? DEFAULT_FILE_MODE,
      });
      emitChanges(events);
      resolved = this.overlay.resolve(path, { follow: true, syscall: "open" });
      if (resolved.kind !== "entry") throw providerError("EINVAL", "open", { path });
      existingEntry = await locateDiskEntry(this.rootHandle, resolved.backingPath, "open");
    } else if (existingEntry.kind === "file" && access.truncate && resolved?.kind === "entry") {
      await truncateHandleBytes(existingEntry.handle, 0);
      this.overlay.recordWrite(resolved.logicalPath);
      emitChanges([["change", path]]);
    }
    if (resolved?.kind !== "entry") throw providerError("EINVAL", "open", { path });
    if (existingEntry.kind === "directory" && access.writable) {
      throw providerError("EISDIR", "open", { path });
    }
    const fd = this.nextFd++;
    this.table.set(fd, {
      ino: this.overlay.inodeFor(resolved.logicalPath),
      logicalPath: resolved.logicalPath,
      backingPath: resolved.backingPath,
      type: existingEntry.kind,
      position: 0,
      readable: access.readable,
      writable: access.writable,
      append: access.append,
    });

    return fd;
  }

  close(fd: number): void {
    this.require(fd, "close");
    this.table.delete(fd);
  }

  async read(
    params: Readonly<{
      fd: number;
      length: number;
      position: number | null;
      ensurePermission: (perm: "read" | "readwrite", syscall: string, p: string) => Promise<void>;
    }>,
  ): Promise<Uint8Array<ArrayBuffer>> {
    const entry = this.require(params.fd, "read");
    if (!entry.readable) throw providerError("EBADF", "read", { path: entry.logicalPath });
    if (entry.type === "directory") {
      throw providerError("EISDIR", "read", { path: entry.logicalPath });
    }
    if (entry.orphanData !== undefined) {
      const at = params.position ?? entry.position;
      const chunk = entry.orphanData.slice(at, at + params.length);
      if (params.position === null) entry.position += chunk.byteLength;
      if (entry.orphanTimes !== undefined) entry.orphanTimes.atimeMs = Date.now();

      return chunk;
    }
    await params.ensurePermission("read", "read", entry.logicalPath);
    const disk = await locateDiskEntry(this.rootHandle, entry.backingPath, "read");
    if (disk.kind !== "file") throw providerError("EISDIR", "read", { path: entry.logicalPath });
    const at = params.position ?? entry.position;
    const chunk = await readHandleRange(disk.handle, at, params.length);
    if (params.position === null) entry.position += chunk.byteLength;
    this.overlay.recordAccess(entry.logicalPath);

    return chunk;
  }

  async write(
    params: Readonly<{
      fd: number;
      data: Uint8Array;
      position: number | null;
      ensurePermission: (perm: "read" | "readwrite", syscall: string, p: string) => Promise<void>;
      emitChanges: (events: readonly (readonly [WatchEvent, string])[]) => void;
    }>,
  ): Promise<number> {
    const entry = this.require(params.fd, "write");
    if (!entry.writable) throw providerError("EBADF", "write", { path: entry.logicalPath });
    if (entry.type !== "file") throw providerError("EISDIR", "write", { path: entry.logicalPath });
    if (entry.orphanData !== undefined) {
      const at = entry.append ? entry.orphanData.byteLength : (params.position ?? entry.position);
      const merged = new Uint8Array(
        Math.max(entry.orphanData.byteLength, at + params.data.byteLength),
      );
      merged.set(entry.orphanData);
      merged.set(params.data, at);
      entry.orphanData = merged;
      if (params.position === null || entry.append) entry.position = at + params.data.byteLength;
      if (entry.orphanTimes !== undefined) {
        const now = Date.now();
        entry.orphanTimes.mtimeMs = now;
        entry.orphanTimes.ctimeMs = now;
      }

      return params.data.byteLength;
    }
    await params.ensurePermission("readwrite", "write", entry.logicalPath);
    const disk = await locateDiskEntry(this.rootHandle, entry.backingPath, "write");
    if (disk.kind !== "file") throw providerError("EISDIR", "write", { path: entry.logicalPath });
    const file = await disk.handle.getFile();
    const at = entry.append ? file.size : (params.position ?? entry.position);
    const written = await writeHandleRange(disk.handle, at, params.data);
    if (params.position === null || entry.append) entry.position = at + written;
    this.overlay.recordWrite(entry.logicalPath);
    params.emitChanges([["change", entry.logicalPath]]);

    return written;
  }

  async fstat(
    params: Readonly<{
      fd: number;
      ensurePermission: (perm: "read" | "readwrite", syscall: string, p: string) => Promise<void>;
      statEntryOnDisk: (logical: string, backing: string, syscall: string) => Promise<StatData>;
    }>,
  ): Promise<StatData> {
    const entry = this.require(params.fd, "fstat");
    if (entry.orphanData !== undefined) {
      const times = entry.orphanTimes ?? {
        atimeMs: Date.now(),
        mtimeMs: Date.now(),
        ctimeMs: Date.now(),
        birthtimeMs: Date.now(),
      };

      return buildStatData({
        type: "file",
        ino: entry.ino,
        size: entry.orphanData.byteLength,
        mode: entry.orphanMode ?? DEFAULT_FILE_MODE,
        nlink: 0,
        ...times,
      });
    }
    await params.ensurePermission("read", "fstat", entry.logicalPath);

    return params.statEntryOnDisk(entry.logicalPath, entry.backingPath, "fstat");
  }

  async ftruncate(
    params: Readonly<{
      fd: number;
      length: number;
      ensurePermission: (perm: "read" | "readwrite", syscall: string, p: string) => Promise<void>;
      emitChanges: (events: readonly (readonly [WatchEvent, string])[]) => void;
    }>,
  ): Promise<void> {
    const entry = this.require(params.fd, "ftruncate");
    if (!entry.writable) throw providerError("EBADF", "ftruncate", { path: entry.logicalPath });
    if (entry.type !== "file") {
      throw providerError("EISDIR", "ftruncate", { path: entry.logicalPath });
    }
    if (entry.orphanData !== undefined) {
      entry.orphanData = resizeBytes(entry.orphanData, params.length);
      if (entry.orphanTimes !== undefined) {
        const now = Date.now();
        entry.orphanTimes.mtimeMs = now;
        entry.orphanTimes.ctimeMs = now;
      }

      return;
    }
    await params.ensurePermission("readwrite", "ftruncate", entry.logicalPath);
    const disk = await locateDiskEntry(this.rootHandle, entry.backingPath, "ftruncate");
    if (disk.kind !== "file") {
      throw providerError("EISDIR", "ftruncate", { path: entry.logicalPath });
    }
    await truncateHandleBytes(disk.handle, params.length);
    this.overlay.recordWrite(entry.logicalPath);
    params.emitChanges([["change", entry.logicalPath]]);
  }
}
