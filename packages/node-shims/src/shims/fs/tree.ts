/**
 * The in-memory tree behind the `fs` shim: nodes, path resolution, Node-shaped errors and Stats.
 */
import { Buffer } from "buffer";
import path from "path-browserify";
import { hostLog } from "../host-log.ts";

declare global {
  /** Debug trace of failed lookups of the paths a past investigation followed; bounded. */
  var __WLOG: string[] | undefined;
  /** Count of file system errors raised, used to bound the error trace. */
  var __FSERR: number | undefined;
}

/** A path as Node accepts one: a string, a `file:` URL or a byte string. */
export type PathLike = string | URL | Uint8Array;

/** The data a write accepts. */
export type WriteData = string | Uint8Array | ArrayBuffer;

/** The text or buffer encodings a read can return. */
export type Encoding = BufferEncoding | "buffer";

/** Options of the read functions: an encoding name, or an object holding one. */
export type ReadOptions =
  Encoding | { encoding?: Encoding | null | undefined; flag?: string } | null;

/** Options of the write functions. */
export interface WriteOptions {
  encoding?: string | null | undefined;
  mode?: number | undefined;
  flag?: string | undefined;
}

/** Options of `mkdir`. */
export interface MkdirOptions {
  recursive?: boolean | undefined;
  mode?: number | undefined;
}

/** Options of `rm` and `rmdir`. */
export interface RemoveOptions {
  recursive?: boolean | undefined;
  force?: boolean | undefined;
}

/** A Node-style completion callback: the error, or null and the value. */
export type Callback<R> = (error: Error | null, value?: R) => void;
export const S_IFDIR = 0o040000;
export const S_IFREG = 0o100000;
export const S_IFLNK = 0o120000;
const DIR_MODE = 0o755;
const MAX_LINK_DEPTH = 32;
export const OWNER_ID = 1000;
export const BLOCK_SIZE = 4096;
export const SECTOR_SIZE = 512;
const WLOG_LIMIT = 40;
const FSERR_LIMIT = 600;
const PATH_LOG_LENGTH = 60;
// Frame offsets are one deeper than the call site of mkErr because `trace` adds its own frame.
const STACK_SKIP = 4;
const WLOG_STACK_END = 10;
const FSERR_STACK_END = 9;

const S_IFMT = 0o170000;

/** The numeric constants of Node's `fs.constants` that the CLI reads. */
export const fsConstants = {
  F_OK: 0,
  R_OK: 4,
  W_OK: 2,
  X_OK: 1,
  O_RDONLY: 0,
  O_WRONLY: 1,
  O_RDWR: 2,
  O_CREAT: 0o100,
  O_EXCL: 0o200,
  O_TRUNC: 0o1000,
  O_APPEND: 0o2000,
  S_IFMT,
  S_IFREG,
  S_IFDIR,
  S_IFLNK,
  COPYFILE_EXCL: 1,
};

const MESSAGES = {
  ENOENT: "no such file or directory",
  EEXIST: "file already exists",
  ENOTDIR: "not a directory",
  EISDIR: "illegal operation on a directory",
  ENOTEMPTY: "directory not empty",
  EBADF: "bad file descriptor",
  EINVAL: "invalid argument",
  EACCES: "permission denied",
} as const;

const ERRNOS = {
  ENOENT: 2,
  EEXIST: 17,
  ENOTDIR: 20,
  EISDIR: 21,
  ENOTEMPTY: 39,
  EBADF: 9,
  EINVAL: 22,
  EACCES: 13,
} as const;

type ErrorCode = keyof typeof MESSAGES;

/** An error with the fields Node puts on a file system error: `code`, `errno`, `syscall` and `path`, and `dest` for two-path operations. */
export class FsError extends Error {
  code: string;

  errno: number;

  syscall: string;

  path: string;

  dest?: string;

  constructor(code: ErrorCode, syscall: string, target: string, dest?: string) {
    super(
      `${code}: ${MESSAGES[code]}, ${syscall} '${target}'${dest === undefined ? "" : ` -> '${dest}'`}`,
    );
    this.code = code;
    this.errno = -ERRNOS[code];
    this.syscall = syscall;
    this.path = target;
    if (dest !== undefined) this.dest = dest;
  }

  /** Reports the failure as that of another syscall on another path, as the public operations do for a lookup failure. */
  relabel(syscall: string, target: string): void {
    this.syscall = syscall;
    this.path = target;
  }

  /** Replaces the first occurrence of `from` in the message. */
  reword(from: string, to: string): void {
    this.message = this.message.replace(from, to);
  }
}

export const encoder = new TextEncoder();
export const decoder = new TextDecoder();

/** A compact call-site trace for the debug logs: stack frames `from` to `to`, with page origins stripped. */
function trace(from: number, to: number): string {
  return (new Error().stack ?? "")
    .split("\n")
    .slice(from, to)
    .map((line) => line.trim().replace(/\(?https?:\/\/[^/]*\//, "("))
    .join(" <- ");
}

/** Builds the error for a failed operation, and records it in the bounded debug logs. */
export function mkErr(code: ErrorCode, syscall: string, target: PathLike, dest?: string): FsError {
  const text = String(target);
  const error = new FsError(code, syscall, text, dest);
  const shown = text.replace(/\n/g, "\\n").slice(0, PATH_LOG_LENGTH);
  if (/a\.txt|^\d+,\d+/.test(text) && (globalThis.__WLOG ??= []).length < WLOG_LIMIT) {
    globalThis.__WLOG.push(`${code} ${syscall} ${shown} @ ${trace(STACK_SKIP, WLOG_STACK_END)}`);
  }
  globalThis.__FSERR = (globalThis.__FSERR ?? 0) + 1;
  if (globalThis.__FSERR <= FSERR_LIMIT) {
    hostLog(`fs-error ${code} ${syscall} ${shown} @ ${trace(STACK_SKIP, FSERR_STACK_END)}`);
  }

  return error;
}

/** Whether a caught value is an error built by `mkErr`. */
export function isFsError(value: unknown): value is FsError {
  return value instanceof FsError;
}

/** Re-raises a lookup error with the syscall and path of the operation that failed, as Node reports them. */
export function rethrow(error: unknown, syscall: string, target: PathLike): never {
  if (isFsError(error)) error.relabel(syscall, String(target));
  throw error;
}

/** Whether a failed lookup should be reported as `undefined` because the caller passed `throwIfNoEntry: false`. */
export function isQuietMiss(
  error: unknown,
  options: { throwIfNoEntry?: boolean } | undefined,
): boolean {
  return options?.throwIfNoEntry === false && isFsError(error) && error.code === "ENOENT";
}

export const now = (): number => Date.now();

export interface Times {
  mtimeMs: number;
  atimeMs: number;
  ctimeMs: number;
  birthtimeMs: number;
}

export interface NodeBase extends Times {
  mode: number;
}

export interface FileNode extends NodeBase {
  type: "file";
  data: Uint8Array;
}

export interface DirNode extends NodeBase {
  type: "dir";
  children: Map<string, TreeNode>;
}

export interface LinkNode extends NodeBase {
  type: "link";
  target: string;
}

export type TreeNode = FileNode | DirNode | LinkNode;

/** Fresh timestamps for a node created now. */
export function stamp(): Times {
  const time = now();

  return { mtimeMs: time, atimeMs: time, ctimeMs: time, birthtimeMs: time };
}

export const root: DirNode = { type: "dir", mode: DIR_MODE, ...stamp(), children: new Map() };

const cwd = (): string => globalThis.process.cwd();

/** The absolute, normalised form of a path, resolved against the process working directory. */
export function abs(target: PathLike): string {
  const text = target instanceof URL ? target.pathname : String(target);

  return path.resolve(text.startsWith("/") ? text : path.join(cwd(), text));
}

export interface Located<N extends TreeNode = TreeNode> {
  node: N;
  full: string;
}

export interface Parented {
  dir: DirNode;
  name: string;
  full: string;
}

/** Resolves a path to its node, following symlinks in every segment and in the last one unless `follow` is false; a followed result is never a symlink. */
export function locate(
  target: PathLike,
  follow?: true,
  depth?: number,
): Located<FileNode | DirNode>;
export function locate(target: PathLike, follow: boolean, depth?: number): Located;
export function locate(target: PathLike, follow = true, depth = 0): Located {
  if (depth > MAX_LINK_DEPTH) throw mkErr("EINVAL", "stat", target);
  const parts = abs(target).split("/").filter(Boolean);
  let node: TreeNode = root;
  let full = "";
  const last = parts.length - 1;
  for (const [index, name] of parts.entries()) {
    if (node.type !== "dir") throw mkErr("ENOTDIR", "stat", target);
    full += `/${name}`;
    const child: TreeNode | undefined = node.children.get(name);
    if (!child) throw mkErr("ENOENT", "stat", target);
    node = child;
    if (node.type === "link" && (follow || index < last)) {
      const rest = index < last ? `/${parts.slice(index + 1).join("/")}` : "";

      return locate(path.resolve(path.dirname(full), node.target) + rest, follow, depth + 1);
    }
  }

  return { node, full: full || "/" };
}

/** Resolves the directory that holds a path's last segment, following symlinks in the segments before it. */
export function locateParent(target: PathLike, depth = 0): Parented {
  if (depth > MAX_LINK_DEPTH) throw mkErr("EINVAL", "stat", target);
  const parts = abs(target).split("/").filter(Boolean);
  let node: DirNode = root;
  let full = "";
  const last = parts.length - 1;
  for (const [index, name] of parts.entries()) {
    full += `/${name}`;
    if (index === last) return { dir: node, name, full };
    const child: TreeNode | undefined = node.children.get(name);
    if (!child) throw mkErr("ENOENT", "stat", target);
    if (child.type === "link") {
      const rest = parts.slice(index + 1).join("/");

      return locateParent(`${path.resolve(path.dirname(full), child.target)}/${rest}`, depth + 1);
    }
    if (child.type !== "dir") throw mkErr("ENOTDIR", "stat", target);
    node = child;
  }

  return { dir: node, name: "", full };
}

/** The bytes of written data of any accepted kind; a value of another kind is written as its string form. */
export function toBytes(data: unknown): Uint8Array {
  if (typeof data === "string") return encoder.encode(data);
  if (data instanceof Uint8Array) return data;
  if (ArrayBuffer.isView(data))
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);

  return encoder.encode(String(data));
}

/** The encoding named by a read's options argument. */
export function optionEncoding(options: ReadOptions | undefined): Encoding | null | undefined {
  return typeof options === "string" ? options : options?.encoding;
}

/** File bytes in the requested form: a Buffer, or text in the named encoding. */
export function output(bytes: Uint8Array, encoding: Encoding | null | undefined): Buffer | string {
  if (!encoding || encoding === "buffer") return Buffer.from(bytes);

  return encoding === "utf8" || encoding === "utf-8"
    ? decoder.decode(bytes)
    : Buffer.from(bytes).toString(encoding);
}
