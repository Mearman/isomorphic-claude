/**
 * Pure Web/TS base64 codec, POSIX stat/statfs parsers, and busybox errno mappers (zero `node:buffer` dependency).
 */
import { providerError, type ErrorCode } from "providers-contract/errors.ts";
import type { StatData, StatfsData } from "providers-contract/operations.ts";

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();
const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_TABLE_SIZE = 256;
const B64_INVALID = 255;
const B64_LOOKUP = new Uint8Array(B64_TABLE_SIZE).fill(B64_INVALID);
for (let i = 0; i < B64_ALPHABET.length; i += 1) {
  B64_LOOKUP[B64_ALPHABET.charCodeAt(i)] = i;
}

const HEX_RADIX = 16;
const DECIMAL_RADIX = 10;
const PERM_MASK = 0o7777;
const MS_PER_SECOND = 1000;
const B64_PAD_CHECK = 3;
const B64_SHIFT_18 = 18;
const B64_SHIFT_16 = 16;
const B64_SHIFT_12 = 12;
const B64_SHIFT_8 = 8;
const B64_SHIFT_6 = 6;
const B64_BYTE_STEP = 3;
const B64_MASK_6BIT = 63;
const BYTE_MASK = 255;
const STAT_PARTS_COUNT = 10;
const STATFS_PARTS_COUNT = 6;

/** Encodes raw bytes to standard base64 cleanly in both browsers and Node without `Buffer`. */
export function encodeBase64(bytes: Readonly<Uint8Array>): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i += B64_BYTE_STEP) {
    const a = bytes[i] ?? 0;
    const hasB = i + 1 < bytes.byteLength;
    const hasC = i + 2 < bytes.byteLength;
    const b = bytes[i + 1] ?? 0;
    const c = bytes[i + 2] ?? 0;
    const triple = (a << B64_SHIFT_16) | (b << B64_SHIFT_8) | c;
    out += B64_ALPHABET[(triple >> B64_SHIFT_18) & B64_MASK_6BIT] ?? "";
    out += B64_ALPHABET[(triple >> B64_SHIFT_12) & B64_MASK_6BIT] ?? "";
    out += hasB ? (B64_ALPHABET[(triple >> B64_SHIFT_6) & B64_MASK_6BIT] ?? "") : "=";
    out += hasC ? (B64_ALPHABET[triple & B64_MASK_6BIT] ?? "") : "=";
  }

  return out;
}

/** Encodes UTF-8 text to base64. */
export function encodeUtf8Base64(text: string): string {
  return encodeBase64(ENCODER.encode(text));
}

/** Decodes base64 (ignoring whitespace) into raw bytes. */
export function decodeBase64(raw: string): Uint8Array<ArrayBuffer> {
  const clean = raw.replace(/[\r\n\s]/gu, "");
  if (clean.length === 0) return new Uint8Array(0);
  const pad = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  const outLen = Math.max(0, (clean.length / (B64_BYTE_STEP + 1)) * B64_BYTE_STEP - pad);
  const out = new Uint8Array(outLen);
  let outIdx = 0;
  for (let i = 0; i < clean.length; i += B64_BYTE_STEP + 1) {
    const c0 = B64_LOOKUP[clean.charCodeAt(i)] ?? 0;
    const c1 = B64_LOOKUP[clean.charCodeAt(i + 1)] ?? 0;
    const ch2 = clean.charAt(i + 2);
    const ch3 = clean.charAt(i + B64_PAD_CHECK);
    const c2 = ch2 === "=" ? 0 : (B64_LOOKUP[clean.charCodeAt(i + 2)] ?? 0);
    const c3 = ch3 === "=" ? 0 : (B64_LOOKUP[clean.charCodeAt(i + B64_PAD_CHECK)] ?? 0);
    const triple = (c0 << B64_SHIFT_18) | (c1 << B64_SHIFT_12) | (c2 << B64_SHIFT_6) | c3;
    if (outIdx < outLen) out[outIdx++] = (triple >> B64_SHIFT_16) & BYTE_MASK;
    if (ch2 !== "=" && outIdx < outLen) out[outIdx++] = (triple >> B64_SHIFT_8) & BYTE_MASK;
    if (ch3 !== "=" && outIdx < outLen) out[outIdx++] = triple & BYTE_MASK;
  }

  return out;
}

/** Decodes base64 into UTF-8 text. */
export function decodeUtf8Base64(raw: string): string {
  return DECODER.decode(decodeBase64(raw));
}

/** Parses busybox `stat -c "%F|%s|%f|%i|%h|%u|%g|%X|%Y|%Z"` line into {@link StatData}. */
export function parseStatOutput(line: string): StatData {
  const parts = line.trim().split("|");
  if (parts.length < STAT_PARTS_COUNT) {
    throw providerError("EIO", "stat", { path: line });
  }
  const [kindRaw, sizeRaw, modeHexRaw, inoRaw, nlinkRaw, uidRaw, gidRaw, aRaw, mRaw, cRaw] = parts;
  const type: StatData["type"] =
    kindRaw === "directory"
      ? "directory"
      : kindRaw === "symbolic link"
        ? "symlink"
        : kindRaw === "regular file" || kindRaw === "regular empty file"
          ? "file"
          : "other";
  const mtimeMs = Number.parseInt(mRaw ?? "0", DECIMAL_RADIX) * MS_PER_SECOND;

  return {
    type,
    size: Number.parseInt(sizeRaw ?? "0", DECIMAL_RADIX),
    mode: Number.parseInt(modeHexRaw ?? "0", HEX_RADIX) & PERM_MASK,
    ino: Number.parseInt(inoRaw ?? "0", DECIMAL_RADIX),
    nlink: Number.parseInt(nlinkRaw ?? "1", DECIMAL_RADIX),
    uid: Number.parseInt(uidRaw ?? "0", DECIMAL_RADIX),
    gid: Number.parseInt(gidRaw ?? "0", DECIMAL_RADIX),
    atimeMs: Number.parseInt(aRaw ?? "0", DECIMAL_RADIX) * MS_PER_SECOND,
    mtimeMs,
    ctimeMs: Number.parseInt(cRaw ?? "0", DECIMAL_RADIX) * MS_PER_SECOND,
    birthtimeMs: mtimeMs,
  };
}

/** Parses busybox `stat -f -c "%S|%b|%f|%a|%c|%d"` into {@link StatfsData}. */
export function parseStatfsOutput(line: string): StatfsData {
  const parts = line.trim().split("|");
  if (parts.length < STATFS_PARTS_COUNT) {
    throw providerError("EIO", "statfs");
  }
  const [bsizeRaw, blocksRaw, bfreeRaw, bavailRaw, filesRaw, ffreeRaw] = parts;

  return {
    blockSize: Number.parseInt(bsizeRaw ?? "4096", DECIMAL_RADIX),
    blocks: Number.parseInt(blocksRaw ?? "0", DECIMAL_RADIX),
    blocksFree: Number.parseInt(bfreeRaw ?? "0", DECIMAL_RADIX),
    blocksAvailable: Number.parseInt(bavailRaw ?? "0", DECIMAL_RADIX),
    files: Number.parseInt(filesRaw ?? "0", DECIMAL_RADIX),
    filesFree: Number.parseInt(ffreeRaw ?? "0", DECIMAL_RADIX),
  };
}

const ERRNO_MAP = new Map<string, ErrorCode>([
  ["EACCES", "EACCES"],
  ["EAGAIN", "EAGAIN"],
  ["EBADF", "EBADF"],
  ["EBUSY", "EBUSY"],
  ["EEXIST", "EEXIST"],
  ["EINVAL", "EINVAL"],
  ["EIO", "EIO"],
  ["EISDIR", "EISDIR"],
  ["ELOOP", "ELOOP"],
  ["EMFILE", "EMFILE"],
  ["ENOENT", "ENOENT"],
  ["ENOSYS", "ENOSYS"],
  ["ENOTDIR", "ENOTDIR"],
  ["ENOTEMPTY", "ENOTEMPTY"],
  ["EPERM", "EPERM"],
  ["EPIPE", "EPIPE"],
  ["ESRCH", "ESRCH"],
  ["EXDEV", "EXDEV"],
]);

/** Maps a guest busybox shell stderr message or symbolic errno code to a `ProviderError`. */
export function mapGuestErrno(
  rawCodeOrMessage: string,
  syscall: string,
  targetPath?: string,
): Error {
  const trimmed = rawCodeOrMessage.trim();
  const direct = ERRNO_MAP.get(trimmed);
  if (direct !== undefined) {
    return providerError(direct, syscall, targetPath === undefined ? {} : { path: targetPath });
  }
  const lower = trimmed.toLowerCase();
  const code: ErrorCode =
    lower.includes("symbolic link loop") || lower.includes("too many levels")
      ? "ELOOP"
      : lower.includes("directory not empty") || lower.includes("not empty")
        ? "ENOTEMPTY"
        : lower.includes("not a directory")
          ? "ENOTDIR"
          : lower.includes("is a directory")
            ? "EISDIR"
            : lower.includes("no such file")
              ? "ENOENT"
              : lower.includes("file exists")
                ? "EEXIST"
                : lower.includes("permission denied") || lower.includes("read-only")
                  ? "EACCES"
                  : lower.includes("operation not permitted")
                    ? "EPERM"
                    : lower.includes("resource busy")
                      ? "EBUSY"
                      : lower.includes("invalid argument")
                        ? "EINVAL"
                        : "EIO";

  return providerError(code, syscall, targetPath === undefined ? {} : { path: targetPath });
}
