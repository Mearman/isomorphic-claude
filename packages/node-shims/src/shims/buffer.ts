/**
 * Node's `buffer` for the browser: the npm polyfill plus `constants`, `isUtf8` and `isAscii`, which it lacks.
 */
// The file is named, not the directory: Node does not resolve a directory import.
import * as polyfill from "buffer/index.js";

/** The largest value of a single byte that is ASCII. */
const MAX_ASCII = 127;

/** Bits of a 32-bit length, the polyfill's limit on a buffer. */
const LENGTH_BITS = 32;

/** The bits Node's maximum string length is reduced from. */
const STRING_LENGTH_BITS = 29;

/** What Node's maximum string length is reduced by. */
const STRING_LENGTH_MARGIN = 24;

export const Buffer = polyfill.Buffer;
export const SlowBuffer = polyfill.SlowBuffer;
export const kMaxLength = polyfill.kMaxLength;
export const INSPECT_MAX_BYTES = polyfill.INSPECT_MAX_BYTES;

/** The limits Node reports in `buffer.constants`. */
export const constants = {
  MAX_LENGTH: 2 ** LENGTH_BITS,
  MAX_STRING_LENGTH: 2 ** STRING_LENGTH_BITS - STRING_LENGTH_MARGIN,
};

/** Whether `bytes` decode as well-formed UTF-8. */
export const isUtf8 = (bytes: ArrayBuffer | ArrayBufferView): boolean => {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);

    return true;
  } catch {
    return false;
  }
};

/** Whether every byte of `bytes` is ASCII. */
export const isAscii = (bytes: Readonly<Iterable<number>>): boolean => {
  for (const byte of bytes) if (byte > MAX_ASCII) return false;

  return true;
};

export const atob_ = globalThis.atob;
export const btoa_ = globalThis.btoa;

export default { Buffer, SlowBuffer, kMaxLength, INSPECT_MAX_BYTES, constants, isUtf8, isAscii };
