/**
 * Verifies a downloaded tarball against the registry's `dist.integrity` (an SSRI string, `sha512-` and base64) while it streams. Web Crypto cannot digest a stream in chunks, so the hash is incremental (`@noble/hashes`).
 */
import { sha512 } from "@noble/hashes/sha2.js";

/** The downloaded bytes do not hash to the integrity the registry published. */
export class IntegrityMismatchError extends Error {
  override name = "IntegrityMismatchError";
}

/** The integrity string is not one this code can check (no `sha512-` token). */
export class UnsupportedIntegrityError extends Error {
  override name = "UnsupportedIntegrityError";
}

const SHA512_TOKEN = /^sha512-([A-Za-z0-9+/]+={0,2})$/;

/** The base64 digest of the first `sha512-` token of an SSRI string. */
function sha512Digest(integrity: string): string {
  for (const token of integrity.split(/\s+/)) {
    const match = SHA512_TOKEN.exec(token);
    if (match?.[1] !== undefined) {
      return match[1];
    }
  }
  throw new UnsupportedIntegrityError("the registry's integrity string has no sha512 digest");
}

/** Base64 of bytes, in chunks so a long input does not overflow the argument list. */
function toBase64(bytes: Uint8Array): string {
  const chunk = 0x8000;
  let binary = "";
  for (let at = 0; at < bytes.length; at += chunk) {
    binary += String.fromCharCode(...bytes.subarray(at, at + chunk));
  }

  return btoa(binary);
}

/**
 * Wraps a byte stream so that its end fails unless the bytes hash to `integrity`.
 * @param integrity - The SSRI string; its first `sha512-` token is checked.
 * @returns A transform that passes every chunk through unchanged and errors at the end of the stream on a mismatch.
 * @throws `UnsupportedIntegrityError` immediately when the string has no sha512 token; the transform's readable errors with `IntegrityMismatchError` at the end of a stream that does not match.
 */
export function verifyIntegrity(integrity: string): TransformStream<Uint8Array, Uint8Array> {
  const expected = sha512Digest(integrity);
  const hash = sha512.create();

  return new TransformStream({
    transform(chunk, controller) {
      hash.update(chunk);
      controller.enqueue(chunk);
    },
    flush() {
      const actual = toBase64(hash.digest());
      if (actual !== expected) {
        throw new IntegrityMismatchError("the downloaded tarball does not match its integrity");
      }
    },
  });
}
