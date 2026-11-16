import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { streamOf } from "../testing/latest-fixtures.ts";
import { IntegrityMismatchError, UnsupportedIntegrityError, verifyIntegrity } from "./integrity.ts";

const BYTES = Uint8Array.from({ length: 100_000 }, (_, index) => (index * 31) % 256);
const GOOD = `sha512-${createHash("sha512").update(BYTES).digest("base64")}`;

/** Reads a stream to its end, concatenating the chunks. */
async function drain(stream: Readonly<ReadableStream<Uint8Array>>): Promise<number> {
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.length;
  }

  return total;
}

describe("verifyIntegrity", () => {
  it.each([1, 999, 65_536])("passes bytes that match, chunked by %i", async (chunk) => {
    const total = await drain(streamOf(BYTES, chunk).pipeThrough(verifyIntegrity(GOOD)));
    expect(total).toBe(BYTES.length);
  });

  it("uses the sha512 token among several", async () => {
    await expect(
      drain(streamOf(BYTES, 4096).pipeThrough(verifyIntegrity(`sha1-AAAA ${GOOD}`))),
    ).resolves.toBe(BYTES.length);
  });

  it("fails at the end with IntegrityMismatchError when one byte differs", async () => {
    const changed = Uint8Array.from(BYTES);
    changed[500] = (changed[500] ?? 0) ^ 1;
    await expect(drain(streamOf(changed, 4096).pipeThrough(verifyIntegrity(GOOD)))).rejects.toThrow(
      IntegrityMismatchError,
    );
  });

  it("fails when the stream is shorter than the hashed bytes", async () => {
    await expect(
      drain(streamOf(BYTES.subarray(0, 10), 4).pipeThrough(verifyIntegrity(GOOD))),
    ).rejects.toThrow(IntegrityMismatchError);
  });

  it("rejects an integrity string with no sha512 token at once", () => {
    expect(() => verifyIntegrity("sha1-AAAA")).toThrow(UnsupportedIntegrityError);
  });
});
