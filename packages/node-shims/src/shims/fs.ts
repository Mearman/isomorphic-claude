/**
 * Node's `fs` over the provider the shims run against (`provider.ts`): an in-memory POSIX tree in a browser tab unless the host page installed another. The Node surface lives here: path arguments of every kind, `Stats` and `Dirent`, the error shapes callers' handling relies on, the callback and promise forms, streams, and the default export. What a call does to the file system is the provider's: each function turns its arguments into one contract operation. The in-memory tree is seeded from `globalThis.__VFS` (path to string or bytes) and can be read back through `globalThis.__VFS_DUMP`.
 */
import { Buffer } from "buffer";
import path from "path-browserify";
import EventEmitter from "./events.ts";
import { hostLog } from "./host-log.ts";
import { callbackForm, promiseForm, settleLater, splitCallback } from "./fs/forms.ts";
import type { Callback } from "./fs/forms.ts";
import { FileHandle, ReadStream, WriteStream } from "./fs/handles.ts";
import type {
  Encoding,
  MkdirOptions,
  PathLike,
  ReadOptions,
  RemoveOptions,
  WriteData,
  WriteOptions,
} from "./fs/node-api.ts";
import {
  abs,
  decoder,
  fsConstants,
  isQuietMiss,
  mkErr,
  optionEncoding,
  output,
  rethrow,
  toBytes,
  BLOCK_SIZE,
  S_IFDIR,
  S_IFLNK,
  S_IFREG,
  SECTOR_SIZE,
} from "./fs/node-api.ts";
import { isProviderError } from "providers-contract/errors.ts";
import { readEmbeddedFile, statEmbeddedPath } from "./fs/embedded.ts";
import { currentProvider } from "./provider.ts";
import type { StatData, StatfsData } from "providers-contract/operations.ts";
import type { SyncFileSystem } from "providers-contract/provider.ts";

const MS_PER_SECOND = 1000;
const OCTAL = 8;
const STDOUT_FD = 1;
const STDERR_FD = 2;
const O_ACCMODE = 0o3;
const O_RDWR = 0o2;
const O_CREAT = 0o100;
const O_EXCL = 0o200;
const O_TRUNC = 0o1000;
const O_APPEND = 0o2000;

/** The file system the shims run against. */
const provider = (): SyncFileSystem => currentProvider().sync.fs;

/** What an open descriptor was opened for, kept so a child process can write to it after the parent closed it. */
const openFiles = new Map<number, { path: string; append: boolean }>();

/** Node's `fs.Stats`: sizes, times and the `is*` predicates of one node. */
export class Stats {
  dev = 1;

  ino: number;

  nlink: number;

  uid: number;

  gid: number;

  rdev = 0;

  blksize = BLOCK_SIZE;

  mode: number;

  size: number;

  blocks: number;

  atimeMs: number;

  mtimeMs: number;

  ctimeMs: number;

  birthtimeMs: number;

  atime: Date;

  mtime: Date;

  ctime: Date;

  birthtime: Date;

  _t: StatData["type"];

  constructor(data: Readonly<StatData>) {
    this.ino = data.ino;
    this.nlink = data.nlink;
    this.uid = data.uid;
    this.gid = data.gid;
    this.mode =
      (data.type === "directory" ? S_IFDIR : data.type === "symlink" ? S_IFLNK : S_IFREG) |
      data.mode;
    this.size = data.size;
    this.blocks = Math.ceil(this.size / SECTOR_SIZE);
    this.atimeMs = data.atimeMs;
    this.mtimeMs = data.mtimeMs;
    this.ctimeMs = data.ctimeMs;
    this.birthtimeMs = data.birthtimeMs;
    this.atime = new Date(data.atimeMs);
    this.mtime = new Date(data.mtimeMs);
    this.ctime = new Date(data.ctimeMs);
    this.birthtime = new Date(data.birthtimeMs);
    this._t = data.type;
  }

  isFile(): boolean {
    return this._t === "file";
  }

  isDirectory(): boolean {
    return this._t === "directory";
  }

  isSymbolicLink(): boolean {
    return this._t === "symlink";
  }

  isFIFO(): boolean {
    return false;
  }

  isSocket(): boolean {
    return false;
  }

  isBlockDevice(): boolean {
    return false;
  }

  isCharacterDevice(): boolean {
    return false;
  }
}

/** A directory entry as `readdir` with file types returns it: its name, the directory it is in and what kind of node it is. */
export class Dirent {
  name: string;

  parentPath: string;

  path: string;

  _t: StatData["type"];

  constructor(name: string, parentPath: string, type: StatData["type"]) {
    this.name = name;
    this.parentPath = parentPath;
    this.path = parentPath;
    this._t = type;
  }

  isFile(): boolean {
    return this._t === "file";
  }

  isDirectory(): boolean {
    return this._t === "directory";
  }

  isSymbolicLink(): boolean {
    return this._t === "symlink";
  }

  isFIFO(): boolean {
    return false;
  }

  isSocket(): boolean {
    return false;
  }

  isBlockDevice(): boolean {
    return false;
  }

  isCharacterDevice(): boolean {
    return false;
  }
}

/** Creates the files of `files` (absolute path to text or bytes) and their parent directories. */
export function seed(files: Record<string, string | Uint8Array>): void {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
}

/** Every file of the in-memory tree, by absolute path; empty when the provider holds its files elsewhere. */
export function dump(): Record<string, Uint8Array> {
  return currentProvider().dump?.() ?? {};
}

/** Stats of the node a path names, following symlinks; with `throwIfNoEntry: false` a missing path gives `undefined`. */
export function statSync(
  target: PathLike,
  options: Readonly<{ throwIfNoEntry: false }>,
): Stats | undefined;
export function statSync(target: PathLike, options?: { throwIfNoEntry?: boolean }): Stats;
export function statSync(
  target: PathLike,
  options?: { throwIfNoEntry?: boolean },
): Stats | undefined {
  const full = abs(target);
  const embedded = statEmbeddedPath(full);
  if (embedded !== undefined) return new Stats(embedded);
  try {
    return new Stats(provider().stat({ path: full, follow: true }));
  } catch (error) {
    if (isQuietMiss(error, options)) return undefined;

    return rethrow(error, "stat", target);
  }
}

/** Stats of the node a path names without following a final symlink. */
export function lstatSync(
  target: PathLike,
  options: Readonly<{ throwIfNoEntry: false }>,
): Stats | undefined;
export function lstatSync(target: PathLike, options?: { throwIfNoEntry?: boolean }): Stats;
export function lstatSync(
  target: PathLike,
  options?: { throwIfNoEntry?: boolean },
): Stats | undefined {
  const full = abs(target);
  const embedded = statEmbeddedPath(full);
  if (embedded !== undefined) return new Stats(embedded);
  try {
    return new Stats(provider().stat({ path: full, follow: false }));
  } catch (error) {
    if (isQuietMiss(error, options)) return undefined;

    return rethrow(error, "lstat", target);
  }
}

/** Whether a path resolves to a node. */
export function existsSync(target: PathLike): boolean {
  const full = abs(target);
  if (statEmbeddedPath(full) !== undefined) return true;
  try {
    provider().stat({ path: full, follow: true });

    return true;
  } catch {
    return false;
  }
}

/** Throws unless a path resolves to a node; the permission mode is not checked. */
export function accessSync(target: PathLike): void {
  const full = abs(target);
  if (statEmbeddedPath(full) !== undefined) return;
  try {
    provider().stat({ path: full, follow: true });
  } catch (error) {
    rethrow(error, "access", target);
  }
}

/** The absolute path with every symlink resolved. Its `native` property is itself: there is no native variant. */
export function realpathSync(target: PathLike): string {
  const full = abs(target);
  if (statEmbeddedPath(full) !== undefined) return full;
  try {
    return provider().realpath({ path: full });
  } catch (error) {
    return rethrow(error, "realpath", target);
  }
}
realpathSync.native = realpathSync;

/** Creates a directory; with `recursive`, also its missing parents, and returns the first directory created. */
export function mkdirSync(target: PathLike, options?: MkdirOptions | number): string | undefined {
  const recursive = typeof options === "object" && options.recursive === true;
  const mode = typeof options === "number" ? options : options?.mode;
  try {
    return provider().mkdir({
      path: abs(target),
      recursive,
      ...(mode === undefined ? {} : { mode }),
    });
  } catch (error) {
    return rethrow(error, "mkdir", target);
  }
}

/** Removes a directory; it must be empty unless `recursive` is set. */
export function rmdirSync(target: PathLike, options?: RemoveOptions): void {
  try {
    if (options?.recursive === true) {
      const full = abs(target);
      if (provider().stat({ path: full, follow: false }).type !== "directory") {
        throw mkErr("ENOTDIR", "rmdir", target);
      }
      provider().rm({ path: full, recursive: true, force: false });
    } else provider().rmdir({ path: abs(target) });
  } catch (error) {
    rethrow(error, "rmdir", target);
  }
}

/** Removes a file or symlink; a directory fails with EISDIR. */
export function unlinkSync(target: PathLike): void {
  try {
    provider().unlink({ path: abs(target) });
  } catch (error) {
    rethrow(error, "unlink", target);
  }
}

/** Removes a file, or a directory with `recursive`; with `force` any failure to find the path is ignored. */
export function rmSync(target: PathLike, options: Readonly<RemoveOptions> = {}): void {
  try {
    provider().rm({
      path: abs(target),
      recursive: options.recursive === true,
      force: options.force === true,
    });
  } catch (error) {
    rethrow(error, "rm", target);
  }
}

/** The sorted entry names of a directory, or with `withFileTypes` an entry object (with `name` and `parentPath`) for each. */
export function readdirSync(target: PathLike, options: Readonly<{ withFileTypes: true }>): Dirent[];
export function readdirSync(
  target: PathLike,
  options?: { withFileTypes?: boolean } | string | null,
): string[];
export function readdirSync(
  target: PathLike,
  options?: { withFileTypes?: boolean } | string | null,
): string[] | Dirent[] {
  let entries: readonly { name: string; type: StatData["type"] }[];
  try {
    entries = provider().readdir({ path: abs(target) });
  } catch (error) {
    return rethrow(error, "scandir", target);
  }
  if (typeof options === "object" && options?.withFileTypes === true) {
    const parent = abs(target);

    return entries.map((entry) => new Dirent(entry.name, parent, entry.type));
  }

  return entries.map((entry) => entry.name);
}

/** Every byte of an open descriptor's file, from the start. */
function readAllDescriptor(fd: number): Uint8Array {
  try {
    const { size } = provider().fstat({ fd });

    return provider().read({ fd, length: size, position: 0 });
  } catch (error) {
    return rethrow(error, "read", String(fd));
  }
}

/** The contents of a file (or an open descriptor), as a Buffer or as text in the requested encoding. */
export function readFileSync(
  target: PathLike | number,
  options: Encoding | { encoding: Encoding },
): string;
export function readFileSync(target: PathLike | number, options?: ReadOptions): Buffer | string;
export function readFileSync(target: PathLike | number, options?: ReadOptions): Buffer | string {
  if (typeof target === "number") {
    return output(readAllDescriptor(target), optionEncoding(options));
  }
  const full = abs(target);
  const embedded = readEmbeddedFile(full);
  if (embedded !== undefined) {
    return output(embedded, optionEncoding(options));
  }
  try {
    return output(provider().readFile({ path: full }), optionEncoding(options));
  } catch (error) {
    return rethrow(
      error,
      isProviderError(error) && error.data.code === "EISDIR" ? "read" : "open",
      target,
    );
  }
}

/** Writes bytes to the open descriptor `fd`; descriptors 1 and 2 write to the process's output streams. */
function writeBytesToDescriptor(fd: number, bytes: Uint8Array): void {
  if (fd === STDOUT_FD || fd === STDERR_FD) {
    (fd === STDOUT_FD ? globalThis.process.stdout : globalThis.process.stderr).write(
      decoder.decode(bytes),
    );

    return;
  }
  try {
    provider().write({ fd, data: Uint8Array.from(bytes), position: null });
  } catch (error) {
    rethrow(error, "write", String(fd));
  }
}

/** Writes data to a file (or open descriptor), replacing it, or appending with flag "a". */
export function writeFileSync(
  target: PathLike | number,
  data: WriteData,
  options?: WriteOptions | string | null,
): void {
  const settings = typeof options === "object" ? options : null;
  if (typeof target !== "number") hostLog(`writeFile ${String(target)}`);
  if (typeof target === "number") {
    writeBytesToDescriptor(target, toBytes(data));

    return;
  }
  const flag = settings?.flag ?? "w";
  try {
    provider().writeFile({
      path: abs(target),
      data: Uint8Array.from(toBytes(data)),
      flag: flag.startsWith("a") ? "a" : flag.includes("x") ? "wx" : "w",
      ...(settings?.mode === undefined ? {} : { mode: settings.mode }),
    });
  } catch (error) {
    rethrow(error, "open", target);
  }
}

/** Appends data to a file, creating it when missing. */
export function appendFileSync(
  target: PathLike | number,
  data: WriteData,
  options?: WriteOptions | string | null,
): void {
  writeFileSync(target, data, { ...(typeof options === "object" ? options : {}), flag: "a" });
}

/** Moves a node to a new path, replacing whatever is there. */
export function renameSync(from: PathLike, to: PathLike): void {
  try {
    provider().rename({ from: abs(from), to: abs(to) });
  } catch (error) {
    rethrow(error, "rename", from, to);
  }
}

/** Copies a file's contents to another path. */
export function copyFileSync(from: PathLike, to: PathLike): void {
  try {
    provider().copyFile({ from: abs(from), to: abs(to) });
  } catch (error) {
    rethrow(error, "copyfile", from, to);
  }
}

/** Makes `newPath` a second name for the file `existing`. */
export function linkSync(existing: PathLike, newPath: PathLike): void {
  try {
    provider().link({ existing: abs(existing), path: abs(newPath) });
  } catch (error) {
    rethrow(error, "link", existing, newPath);
  }
}

/** Converts a Node timestamp (seconds or Date) to epoch milliseconds for the provider contract. */
function timeMillis(value: number | Date): number {
  return value instanceof Date ? value.getTime() : value * MS_PER_SECOND;
}

/** Like `utimesSync`, for a symlink itself and not what it points to. */
export function lutimesSync(target: PathLike, atime: number | Date, mtime: number | Date): void {
  try {
    provider().lutimes({
      path: abs(target),
      atimeMs: timeMillis(atime),
      mtimeMs: timeMillis(mtime),
    });
  } catch (error) {
    rethrow(error, "lutime", target);
  }
}

/** The size of a file system as Node reports it: block size, blocks, free and available blocks, files and free files. */
export class StatsFs<Count extends number | bigint = number> {
  type: Count;

  bsize: Count;

  blocks: Count;

  bfree: Count;

  bavail: Count;

  files: Count;

  ffree: Count;

  constructor(
    counts: Readonly<
      Record<"type" | "bsize" | "blocks" | "bfree" | "bavail" | "files" | "ffree", Count>
    >,
  ) {
    this.type = counts.type;
    this.bsize = counts.bsize;
    this.blocks = counts.blocks;
    this.bfree = counts.bfree;
    this.bavail = counts.bavail;
    this.files = counts.files;
    this.ffree = counts.ffree;
  }
}

/** The size of the file system holding a path, with bigint counts when asked. */
export function statfsSync(target: PathLike, options: Readonly<{ bigint: true }>): StatsFs<bigint>;
export function statfsSync(target: PathLike, options?: Readonly<{ bigint?: false }>): StatsFs;
export function statfsSync(
  target: PathLike,
  options?: Readonly<{ bigint?: boolean }>,
): StatsFs | StatsFs<bigint> {
  let size: StatfsData;
  try {
    size = provider().statfs({ path: abs(target) });
  } catch (error) {
    return rethrow(error, "statfs", target);
  }
  const counts = {
    type: 0,
    bsize: size.blockSize,
    blocks: size.blocks,
    bfree: size.blocksFree,
    bavail: size.blocksAvailable,
    files: size.files,
    ffree: size.filesFree,
  };
  if (options?.bigint !== true) return new StatsFs(counts);

  return new StatsFs({
    type: BigInt(counts.type),
    bsize: BigInt(counts.bsize),
    blocks: BigInt(Math.trunc(counts.blocks)),
    bfree: BigInt(Math.trunc(counts.bfree)),
    bavail: BigInt(Math.trunc(counts.bavail)),
    files: BigInt(Math.trunc(counts.files)),
    ffree: BigInt(Math.trunc(counts.ffree)),
  });
}

/** The error of using a directory after it was closed. */
class DirClosed extends Error {
  code = "ERR_DIR_CLOSED";

  constructor() {
    super("Directory handle was closed");
  }
}

/** An open directory: its entries are read once, in order, and `close` ends it. */
export class Dir {
  readonly path: string;

  private readonly entries: readonly Dirent[];

  private position = 0;

  private closed = false;

  constructor(directory: string, entries: readonly Dirent[]) {
    this.path = directory;
    this.entries = entries;
  }

  /** The next entry, or null after the last. */
  readSync(): Dirent | null {
    if (this.closed) throw new DirClosed();
    const entry = this.entries[this.position];
    this.position += 1;

    return entry ?? null;
  }

  async read(): Promise<Dirent | null> {
    return promiseForm(() => this.readSync())();
  }

  closeSync(): void {
    if (this.closed) throw new DirClosed();
    this.closed = true;
  }

  async close(): Promise<void> {
    return promiseForm(() => {
      this.closeSync();
    })();
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<Dirent> {
    return {
      next: async (): Promise<IteratorResult<Dirent>> => {
        const entry = await this.read();

        return entry === null ? { done: true, value: undefined } : { done: false, value: entry };
      },
      return: async (): Promise<IteratorResult<Dirent>> => {
        if (!this.closed) this.closeSync();

        return Promise.resolve({ done: true, value: undefined });
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    };
  }
}

/** Opens a directory to read its entries one at a time. */
export function opendirSync(target: PathLike): Dir {
  return new Dir(abs(target), readdirSync(target, { withFileTypes: true }));
}

/** The error `cp` raises for a request Node refuses, with Node's code. */
class CpError extends Error {
  code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** What `cp` may be told. */
export interface CpOptions {
  /** Copy a directory and what is in it. Without it a directory is an error. */
  recursive?: boolean;
  /** Replace a file that exists (the default). */
  force?: boolean;
  /** Fail with EEXIST on a file that exists and is not replaced. */
  errorOnExist?: boolean;
}

/** Copies a file, a symlink or (with `recursive`) a directory tree. */
export function cpSync(
  source: PathLike,
  destination: PathLike,
  options: Readonly<CpOptions> = {},
): void {
  const { recursive = false, force = true, errorOnExist = false } = options;
  const from = abs(source);
  const to = abs(destination);
  const info = lstatSync(from);
  if (info.isDirectory()) {
    if (!recursive) {
      throw new CpError(
        "ERR_FS_EISDIR",
        `Recursive option is not enabled, cannot copy a directory: ${from}`,
      );
    }
    if (to === from || to.startsWith(`${from}/`)) {
      throw new CpError("ERR_FS_CP_EINVAL", `Cannot copy ${from} to a subdirectory of self ${to}`);
    }
    mkdirSync(to, { recursive: true });
    for (const name of readdirSync(from)) cpSync(`${from}/${name}`, `${to}/${name}`, options);

    return;
  }
  const present = lstatSync(to, { throwIfNoEntry: false }) !== undefined;
  if (present && !force) {
    if (errorOnExist) throw new CpError("ERR_FS_CP_EEXIST", `Target already exists: ${to}`);

    return;
  }
  if (info.isSymbolicLink()) {
    if (present) unlinkSync(to);
    symlinkSync(readlinkSync(from), to);

    return;
  }
  copyFileSync(from, to);
}

/** Sets a node's access and modification times, in seconds or as dates. */
export function utimesSync(target: PathLike, atime: number | Date, mtime: number | Date): void {
  try {
    provider().utimes({
      path: abs(target),
      atimeMs: timeMillis(atime),
      mtimeMs: timeMillis(mtime),
    });
  } catch (error) {
    rethrow(error, "utime", target);
  }
}

/** Sets an open file descriptor's access and modification times, in seconds or as dates. */
export function futimesSync(fd: number, atime: number | Date, mtime: number | Date): void {
  const file = openFiles.get(fd);
  if (file === undefined) throw mkErr("EBADF", "futime", String(fd));
  try {
    provider().utimes({
      path: file.path,
      atimeMs: timeMillis(atime),
      mtimeMs: timeMillis(mtime),
    });
  } catch (error) {
    rethrow(error, "futime", file.path);
  }
}

/** Sets a node's permission bits, from a number or an octal string. */
export function chmodSync(target: PathLike, mode: number | string): void {
  try {
    provider().chmod({
      path: abs(target),
      mode: typeof mode === "string" ? parseInt(mode, OCTAL) : mode,
    });
  } catch (error) {
    rethrow(error, "chmod", target);
  }
}

/** Accepts and ignores an ownership change: every node belongs to one user. */
export function chownSync(): void {
  // Nothing to change: there is one owner.
}

/** Creates a symlink at `target` pointing to `linkTarget`. */
export function symlinkSync(linkTarget: PathLike, target: PathLike): void {
  try {
    provider().symlink({ target: String(linkTarget), path: abs(target) });
  } catch (error) {
    rethrow(error, "symlink", target);
  }
}

/** The target a symlink points to. */
export function readlinkSync(target: PathLike): string {
  try {
    return provider().readlink({ path: abs(target) });
  } catch (error) {
    return rethrow(error, "readlink", target);
  }
}

/** Creates a directory named by a prefix and six random characters, and returns its path. */
export function mkdtempSync(prefix: string): string {
  try {
    return provider().mkdtemp({ prefix: abs(prefix) });
  } catch (error) {
    return rethrow(error, "mkdtemp", prefix);
  }
}

/** The provider's open flags for Node's, which may be the string forms or the numeric ones. */
function openFlags(
  target: PathLike,
  flags: string | number,
): "r" | "r+" | "w" | "w+" | "a" | "a+" | "wx" | "wx+" | "ax" | "ax+" {
  if (typeof flags === "string") {
    const known = ["r", "r+", "w", "w+", "a", "a+", "wx", "wx+", "ax", "ax+"] as const;

    return known.find((candidate) => candidate === flags) ?? "r";
  }
  const both = (flags & O_ACCMODE) === O_RDWR;
  const write = (flags & O_ACCMODE) !== 0;
  if ((flags & O_APPEND) !== 0) return both ? "a+" : "a";
  if ((flags & O_CREAT) !== 0 && (flags & O_EXCL) !== 0) return both ? "wx+" : "wx";
  if ((flags & O_CREAT) !== 0 && (flags & O_TRUNC) !== 0) return both ? "w+" : "w";
  if ((flags & O_CREAT) !== 0 && !existsSync(target)) return both ? "w+" : "w";

  return write ? "r+" : "r";
}

/** Opens a file and returns its descriptor. A directory opens for reading, as on POSIX, and reading it fails. */
export function openSync(target: PathLike, flags: string | number = "r", mode?: number): number {
  hostLog(`open ${String(target)} ${String(flags)}`);
  const opened = openFlags(target, flags);
  try {
    const fd = provider().open({
      path: abs(target),
      flags: opened,
      ...(mode === undefined ? {} : { mode }),
    });
    openFiles.set(fd, { path: abs(target), append: opened.startsWith("a") });

    return fd;
  } catch (error) {
    return rethrow(error, "open", target);
  }
}

/** Releases a descriptor. */
export function closeSync(fd: number): void {
  openFiles.delete(fd);
  try {
    provider().close({ fd });
  } catch (error) {
    // Closing a descriptor twice is harmless to the callers of this shim, though POSIX reports it.
    if (!(isProviderError(error) && error.data.code === "EBADF"))
      rethrow(error, "close", String(fd));
  }
}

/** Stats of the node an open descriptor refers to. */
export function fstatSync(fd: number): Stats {
  try {
    return new Stats(provider().fstat({ fd }));
  } catch (error) {
    return rethrow(error, "fstat", String(fd));
  }
}

/** Reads up to `length` bytes into `buffer` at `offset`, from `position` or the descriptor's own position; returns the count read. */
export function readSync(
  fd: number,
  buffer: Uint8Array,
  offset = 0,
  length = buffer.length - offset,
  position: number | null = null,
): number {
  try {
    const bytes = provider().read({ fd, length, position });
    buffer.set(bytes, offset);

    return bytes.length;
  } catch (error) {
    return rethrow(error, "read", String(fd));
  }
}

/** Writes bytes (or a string) to a descriptor and returns the byte count. With a byte buffer, `offset` and `length` select the part written. */
export function writeSync(
  fd: number,
  data: string | Uint8Array,
  offset?: number,
  length?: number,
): number {
  const bytes = toBytes(
    typeof data === "string" || typeof offset !== "number"
      ? data
      : data.subarray(offset, offset + (length ?? data.length - offset)),
  );
  writeBytesToDescriptor(fd, bytes);

  return bytes.length;
}

/** Truncates the descriptor's file to `length` bytes. */
export function ftruncateSync(fd: number, length = 0): void {
  try {
    provider().ftruncate({ fd, length });
  } catch (error) {
    rethrow(error, "ftruncate", String(fd));
  }
}

/** Accepts and ignores a flush: nothing is buffered. */
export function fsyncSync(): void {
  // Nothing to flush.
}

/** Accepts and ignores a data flush: nothing is buffered. */
export function fdatasyncSync(): void {
  // Nothing to flush.
}

/** Accepts and ignores a descriptor permission change. */
export const fchmodSync = (): void => undefined;

/** Accepts and ignores a descriptor ownership change. */
export const fchownSync = (): void => undefined;

/** A writer onto the file behind a descriptor that keeps working after the descriptor is closed, as a child process's inherited copy of a descriptor does. An unopened descriptor fails with EBADF now. */
export function fdDuplicateWriter(fd: number): (bytes: Uint8Array) => void {
  if (fd === STDOUT_FD || fd === STDERR_FD) {
    return (bytes) => {
      writeBytesToDescriptor(fd, bytes);
    };
  }
  const file = openFiles.get(fd);
  if (file === undefined) throw mkErr("EBADF", "write", String(fd));

  return (bytes) => {
    try {
      provider().writeFile({ path: file.path, data: Uint8Array.from(bytes), flag: "a" });
    } catch (error) {
      rethrow(error, "write", file.path);
    }
  };
}

export const stat = callbackForm(statSync);
export const lstat = callbackForm(lstatSync);
export const access = callbackForm(accessSync);
export const mkdir = callbackForm(mkdirSync);
export const rmdir = callbackForm(rmdirSync);
export const unlink = callbackForm(unlinkSync);
export const rm = callbackForm(rmSync);
export const readdir = callbackForm(readdirSync);
export const readFile = callbackForm(readFileSync);
export const writeFile = callbackForm(writeFileSync);
export const appendFile = callbackForm(appendFileSync);
export const rename = callbackForm(renameSync);
export const copyFile = callbackForm(copyFileSync);
export const utimes = callbackForm(utimesSync);
export const lutimes = callbackForm(lutimesSync);
export const futimes = callbackForm(futimesSync);
export const link = callbackForm(linkSync);
export const statfs = callbackForm(statfsSync);
export const opendir = callbackForm(opendirSync);
export const cp = callbackForm(cpSync);
export const chmod = callbackForm(chmodSync);
export const chown = callbackForm(chownSync);
export const symlink = callbackForm(symlinkSync);
export const readlink = callbackForm(readlinkSync);
export const mkdtemp = callbackForm(mkdtempSync);
export const open = callbackForm(openSync);
export const close = callbackForm(closeSync);
export const fstat = callbackForm(fstatSync);

/** The callback form of `realpathSync`; its `native` property is a second, equivalent callback form. */
export const realpath = (
  ...args: Parameters<ReturnType<typeof callbackForm<[PathLike], string>>>
): void => {
  callbackForm(realpathSync)(...args);
};
realpath.native = callbackForm(realpathSync);

/** Calls back with success on the next tick, for the descriptor operations that change nothing. */
function acknowledge(args: readonly unknown[], name: string): void {
  const { done } = splitCallback(args, name);
  settleLater(() => undefined, done);
}

/** Accepts and ignores a descriptor permission change, then calls back. */
export function fchmod(fd: number, mode: number, done: Callback<undefined>): void;
export function fchmod(...args: readonly unknown[]): void {
  acknowledge(args, "fchmod");
}

/** Accepts and ignores a descriptor ownership change, then calls back. */
export function fchown(fd: number, uid: number, gid: number, done: Callback<undefined>): void;
export function fchown(...args: readonly unknown[]): void {
  acknowledge(args, "fchown");
}

/** Accepts and ignores a flush, then calls back. */
export function fsync(fd: number, done: Callback<undefined>): void;
export function fsync(...args: readonly unknown[]): void {
  acknowledge(args, "fsync");
}

/** Accepts and ignores a data flush, then calls back. */
export function fdatasync(fd: number, done: Callback<undefined>): void;
export function fdatasync(...args: readonly unknown[]): void {
  acknowledge(args, "fdatasync");
}

/** The callback form of `existsSync`: the callback receives only the boolean, as in Node. */
export const exists = (target: PathLike, done: (found: boolean) => void): void => {
  globalThis.process.nextTick(() => {
    done(existsSync(target));
  });
};

/** The callback form of `readSync`; the callback receives the count and the buffer. */
export function read(
  fd: number,
  buffer: Uint8Array,
  offset: number | undefined,
  length: number | undefined,
  position: number | null,
  done: (error: Error | null, bytesRead?: number, buffer?: Uint8Array) => void,
): void;
export function read(...args: readonly unknown[]): void {
  const { done, rest } = splitCallback(args, "read");
  const [fd, buffer, offset, length, position] = rest;
  settleLater(
    () =>
      readSync(
        Number(fd),
        buffer instanceof Uint8Array ? buffer : new Uint8Array(0),
        typeof offset === "number" ? offset : undefined,
        typeof length === "number" ? length : undefined,
        typeof position === "number" ? position : null,
      ),
    done,
    [buffer],
  );
}

/** The callback form of `writeSync`; the callback receives the count and the data. */
export function write(
  fd: number,
  data: string | Uint8Array,
  done: (error: Error | null, bytesWritten?: number, data?: string | Uint8Array) => void,
): void;
export function write(
  fd: number,
  data: string | Uint8Array,
  offset: number,
  length: number | undefined,
  done: (error: Error | null, bytesWritten?: number, data?: string | Uint8Array) => void,
): void;
export function write(fd: number, data: string | Uint8Array, ...args: readonly unknown[]): void {
  const { done, rest } = splitCallback(args, "write");
  const [offset, length] = rest;
  settleLater(
    () =>
      writeSync(
        fd,
        data,
        typeof offset === "number" ? offset : undefined,
        typeof length === "number" ? length : undefined,
      ),
    done,
    [data],
  );
}

const handleOps = {
  fstat: fstatSync,
  read: readSync,
  write: writeSync,
  truncate: ftruncateSync,
  close: closeSync,
  readAll: readAllDescriptor,
  writeBytes: writeBytesToDescriptor,
  utimes: futimesSync,
};

/** The promise forms of the file system functions. */
export const promises = {
  stat: promiseForm(statSync),
  lstat: promiseForm(lstatSync),
  access: promiseForm(accessSync),
  realpath: promiseForm(realpathSync),
  mkdir: promiseForm(mkdirSync),
  rmdir: promiseForm(rmdirSync),
  unlink: promiseForm(unlinkSync),
  rm: promiseForm(rmSync),
  readdir: promiseForm(readdirSync),
  /** Reads a file by path, or the whole content behind a file handle. */
  readFile: async (
    target: PathLike | FileHandle<Stats>,
    options?: ReadOptions,
  ): Promise<Buffer | string> =>
    promiseForm(readFileSync)(target instanceof FileHandle ? target.fd : target, options),
  writeFile: promiseForm(writeFileSync),
  appendFile: promiseForm(appendFileSync),
  rename: promiseForm(renameSync),
  copyFile: promiseForm(copyFileSync),
  utimes: promiseForm(utimesSync),
  lutimes: promiseForm(lutimesSync),
  link: promiseForm(linkSync),
  statfs: promiseForm(statfsSync),
  opendir: promiseForm(opendirSync),
  cp: promiseForm(cpSync),
  chmod: promiseForm(chmodSync),
  chown: promiseForm(chownSync),
  symlink: promiseForm(symlinkSync),
  readlink: promiseForm(readlinkSync),
  mkdtemp: promiseForm(mkdtempSync),
  open: async (
    target: PathLike,
    flags?: string | number,
    mode?: number,
  ): Promise<FileHandle<Stats>> =>
    Promise.resolve(new FileHandle(openSync(target, flags, mode), handleOps)),
  constants: { F_OK: 0, R_OK: fsConstants.R_OK, W_OK: fsConstants.W_OK, X_OK: fsConstants.X_OK },
};

/** Reads a whole file now and returns a stream that emits it on the next tick. The options are accepted and ignored. */
export function createReadStream(target: PathLike, options?: unknown): ReadStream;
export function createReadStream(target: PathLike): ReadStream {
  return new ReadStream(Buffer.from(readFileSync(target)));
}

/** Truncates the file now and returns a stream whose writes append to it. */
export function createWriteStream(target: PathLike, options?: WriteOptions | string): WriteStream {
  writeFileSync(target, "", options);

  return new WriteStream((data) => {
    appendFileSync(target, data);
  });
}

/** How soon a watcher reads again after a read that found changes, and the longest it waits after quiet ones. */
const WATCH_FIRST_POLL_MS = 1;
const WATCH_LONGEST_POLL_MS = 50;
const WATCH_POLL_GROWTH = 2;
/** The interval of `watchFile` when the caller names none, as Node's. */
const WATCH_FILE_INTERVAL_MS = 5007;

/** What `fs.watch` may be told. */
export interface WatchOptions {
  /** Watch everything below a directory too. Default false. */
  recursive?: boolean;
  /** Accepted and ignored: the process lives as long as the page. */
  persistent?: boolean;
  encoding?: string;
}

/** A listener of `fs.watch`: the event, `rename` or `change`, and the name of the entry, relative to the watched path. */
export type WatchListener = (event: string, filename: string) => void;

/** What `fs.watch` returns: it asks the provider for the changes of its path on a timer and emits each as `change`; `close` ends it. */
export class FSWatcher extends EventEmitter {
  private readonly watched: string;

  private readonly id: string;

  private cursor = 0;

  private delay = WATCH_FIRST_POLL_MS;

  private timer: ReturnType<typeof setTimeout> | undefined;

  private closed = false;

  constructor(target: string, id: string) {
    super();
    this.watched = target;
    this.id = id;
    this.timer = setTimeout(() => {
      this.poll();
    }, this.delay);
  }

  private poll(): void {
    if (this.closed) return;
    try {
      const result = provider().changes({ id: this.id, cursor: this.cursor });
      this.cursor = result.cursor;
      for (const change of result.changes) {
        const relative = path.relative(this.watched, change.path);
        this.emit("change", change.event, relative === "" ? path.basename(this.watched) : relative);
      }
      this.delay =
        result.changes.length > 0
          ? WATCH_FIRST_POLL_MS
          : Math.min(this.delay * WATCH_POLL_GROWTH, WATCH_LONGEST_POLL_MS);
      this.timer = setTimeout(() => {
        this.poll();
      }, this.delay);
    } catch (error) {
      this.close();
      this.emit("error", error);
    }
  }

  /** Stops watching: no event follows, and the provider forgets the watch. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    try {
      provider().unwatch({ id: this.id });
    } catch {
      // The provider has already forgotten the watch (its connection ended): nothing is left to release.
    }
    this.emit("close");
  }

  ref(): this {
    return this;
  }

  unref(): this {
    return this;
  }
}

/** Watches a file or directory for changes made by anyone, through the provider's polled watch. */
export function watch(
  target: PathLike,
  second?: WatchOptions | string | WatchListener,
  third?: WatchListener,
): FSWatcher {
  const options = typeof second === "object" ? second : {};
  const listener = typeof second === "function" ? second : third;
  let id: string;
  const absolute = abs(target);
  try {
    id = provider().watch({ path: absolute, recursive: options.recursive === true }).id;
  } catch (error) {
    return rethrow(error, "watch", target);
  }
  const watcher = new FSWatcher(absolute, id);
  if (listener !== undefined) {
    watcher.on("change", (event: string, filename: string) => {
      listener(event, filename);
    });
  }

  return watcher;
}

/** What `fs.watchFile` may be told. */
export interface WatchFileOptions {
  /** How often the file is looked at, in milliseconds. */
  interval?: number;
  persistent?: boolean;
}

/** The listener of `fs.watchFile`: the stats now and before. */
export type WatchFileListener = (current: Stats, previous: Stats) => void;

/** What `fs.watchFile` returns, as Node's does: one emitter per polled path, shared by every listener of that path, whose `ref` and `unref` say whether it keeps the process alive. A caller that keeps it (chokidar does, and stops polling only once it has one) reads it back to tell a live watch. */
export class StatWatcher extends EventEmitter {
  ref(): this {
    return this;
  }

  unref(): this {
    return this;
  }
}

/** The files being polled, by absolute path, each with its listeners, its watcher and its timer. */
const polled = new Map<
  string,
  {
    listeners: Set<WatchFileListener>;
    watcher: StatWatcher;
    timer: ReturnType<typeof setInterval>;
    last: Stats;
  }
>();

/** The stats of a path, or a zeroed set for one that is not there, as `watchFile` reports it. */
function statOrNothing(target: string): Stats {
  return (
    statSync(target, { throwIfNoEntry: false }) ??
    new Stats({
      type: "file",
      mode: 0,
      size: 0,
      uid: 0,
      gid: 0,
      ino: 0,
      nlink: 0,
      atimeMs: 0,
      mtimeMs: 0,
      ctimeMs: 0,
      birthtimeMs: 0,
    })
  );
}

/** Looks at a file every `interval` milliseconds and calls `listener` when its modification time, size or identity changed; returns the path's watcher, the same one for every listener of the path, as Node does. */
export function watchFile(
  target: PathLike,
  second?: WatchFileOptions | WatchFileListener,
  third?: WatchFileListener,
): StatWatcher {
  const options = typeof second === "object" ? second : {};
  const listener = typeof second === "function" ? second : third;
  if (listener === undefined) throw new TypeError("watchFile needs a listener");
  const absolute = abs(target);
  const known = polled.get(absolute);
  if (known !== undefined) {
    known.listeners.add(listener);

    return known.watcher;
  }
  const entry = {
    listeners: new Set([listener]),
    watcher: new StatWatcher(),
    last: statOrNothing(absolute),
    timer: setInterval(() => {
      const current = statOrNothing(absolute);
      const before = entry.last;
      if (
        current.mtimeMs !== before.mtimeMs ||
        current.size !== before.size ||
        current.ino !== before.ino
      ) {
        entry.last = current;
        for (const each of entry.listeners) each(current, before);
      }
    }, options.interval ?? WATCH_FILE_INTERVAL_MS),
  };
  polled.set(absolute, entry);

  return entry.watcher;
}

/** Stops polling a file for one listener, or for all of them when none is named. */
export function unwatchFile(target: PathLike, listener?: WatchFileListener): void {
  const absolute = abs(target);
  const entry = polled.get(absolute);
  if (entry === undefined) return;
  if (listener !== undefined) entry.listeners.delete(listener);
  if (listener === undefined || entry.listeners.size === 0) {
    clearInterval(entry.timer);
    polled.delete(absolute);
    entry.watcher.emit("stop");
  }
}

/** The numeric constants of Node's `fs.constants` that the CLI reads. */
export const constants = fsConstants;

export default {
  statSync,
  lstatSync,
  existsSync,
  accessSync,
  realpathSync,
  mkdirSync,
  rmdirSync,
  unlinkSync,
  rmSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  appendFileSync,
  renameSync,
  copyFileSync,
  utimesSync,
  lutimesSync,
  futimesSync,
  linkSync,
  statfsSync,
  opendirSync,
  cpSync,
  chmodSync,
  chownSync,
  symlinkSync,
  readlinkSync,
  mkdtempSync,
  openSync,
  closeSync,
  fstatSync,
  readSync,
  writeSync,
  ftruncateSync,
  fsyncSync,
  fdatasyncSync,
  stat,
  lstat,
  access,
  mkdir,
  rmdir,
  unlink,
  rm,
  readdir,
  readFile,
  writeFile,
  appendFile,
  rename,
  copyFile,
  utimes,
  lutimes,
  futimes,
  link,
  statfs,
  opendir,
  cp,
  chmod,
  chown,
  symlink,
  readlink,
  mkdtemp,
  open,
  close,
  fstat,
  realpath,
  exists,
  read,
  write,
  fchmodSync,
  fchownSync,
  fchmod,
  fchown,
  fsync,
  fdatasync,
  promises,
  createReadStream,
  createWriteStream,
  watch,
  watchFile,
  unwatchFile,
  constants,
  Stats,
  Dirent,
  Dir,
  StatsFs,
  seed,
  dump,
};
globalThis.__VFS_DUMP = dump;
