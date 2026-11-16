/**
 * Byte conversion shared by the shims' streams.
 */
import { Buffer } from "buffer";

/** What `Buffer.from` can turn into bytes. */
type BufferSource = string | ArrayBuffer | Uint8Array | readonly number[];

/** Whether `value` is an array of numbers, which `Buffer.from` reads as byte values. */
function isNumberArray(value: unknown): value is readonly number[] {
  return Array.isArray(value) && value.every((item) => typeof item === "number");
}

/** Whether `value` is something `Buffer.from` accepts. */
function isBufferSource(value: unknown): value is BufferSource {
  return (
    typeof value === "string" ||
    value instanceof ArrayBuffer ||
    value instanceof Uint8Array ||
    isNumberArray(value)
  );
}

/** The bytes of a chunk, as `Buffer.from` reads it; anything it cannot read is refused with Node's error. */
export function toBuffer(chunk: unknown): Buffer {
  if (!isBufferSource(chunk)) {
    throw new TypeError(
      "The first argument must be of type string or an instance of Buffer, ArrayBuffer, or Array or an Array-like Object.",
    );
  }
  if (typeof chunk === "string") return Buffer.from(chunk);
  if (chunk instanceof ArrayBuffer) return Buffer.from(chunk);
  if (chunk instanceof Uint8Array) return Buffer.from(chunk);

  return Buffer.from(chunk);
}
