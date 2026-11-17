/**
 * What the `fs` shim shows Node code: its option types, constants, Node-shaped errors, path resolution against the working directory and the conversions between bytes and the encodings a read can return.
 */
import { Buffer } from "buffer";
import path from "path-browserify";
import { isProviderError } from "providers-contract/errors.ts";
import type { ProviderError } from "providers-contract/errors.ts";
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
  EPERM: "operation not permitted",
  ELOOP: "too many symbolic links encountered",
  EMFILE: "too many open files",
  EXDEV: "cross-device link not permitted",
  ENOSYS: "function not implemented",
  EIO: "i/o error",
  ESRCH: "no such process",
  EAGAIN: "resource temporarily unavailable",
  EPIPE: "broken pipe",
  EBUSY: "resource busy or locked",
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
  EPERM: 1,
  ELOOP: 40,
  EMFILE: 24,
  EXDEV: 18,
  ENOSYS: 38,
  EIO: 5,
  ESRCH: 3,
  EAGAIN: 11,
  EPIPE: 32,
  EBUSY: 16,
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

/** Re-raises a failure as the operation that failed, as Node reports it: a provider's error becomes an `FsError` naming the public call and the path the caller gave (and the destination of a two-path call); any other error passes through. */
export function rethrow(error: unknown, syscall: string, target: PathLike, dest?: PathLike): never {
  if (isProviderError(error)) throw fromProviderError(error, syscall, target, dest);
  throw error;
}

/** The `FsError` of a provider's failure, under the call the caller made. */
function fromProviderError(
  error: ProviderError,
  syscall: string,
  target: PathLike,
  dest?: PathLike,
): FsError {
  return mkErr(error.data.code, syscall, target, dest === undefined ? undefined : String(dest));
}

/** Whether a failed lookup should be reported as `undefined` because the caller passed `throwIfNoEntry: false`. */
export function isQuietMiss(
  error: unknown,
  options: { throwIfNoEntry?: boolean } | undefined,
): boolean {
  if (options?.throwIfNoEntry !== false) return false;

  return (
    (isFsError(error) && error.code === "ENOENT") ||
    (isProviderError(error) && error.data.code === "ENOENT")
  );
}

export const now = (): number => Date.now();

const cwd = (): string => globalThis.process.cwd();

/** The absolute, normalised form of a path, resolved against the process working directory. */
export function abs(target: PathLike): string {
  const text = target instanceof URL ? target.pathname : String(target);

  return path.resolve(text.startsWith("/") ? text : path.join(cwd(), text));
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
