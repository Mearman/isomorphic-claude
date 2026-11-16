import { gzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { buildTar, buildTarGz } from "../testing/tar-builder.ts";
import { streamOf } from "../testing/latest-fixtures.ts";
import { TarCorruptError, TarEntryNotFoundError, readTarGz } from "./tarball.ts";

const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

const FILES = [
  { path: "package/LICENSE.md", contents: "licence" },
  { path: "package/claude", contents: "the executable".repeat(100) },
  { path: "package/package.json", contents: "{}" },
];

describe("readTarGz", () => {
  it.each([1, 7, 511, 512, 513, 100_000])(
    "returns the wanted entry whole whatever the chunking (%i bytes)",
    async (chunk) => {
      const entry = await readTarGz(streamOf(buildTarGz(FILES), chunk), "package/claude");
      expect(entry.path).toBe("package/claude");
      expect(entry.size).toBe(1400);
      expect(text(entry.bytes)).toBe("the executable".repeat(100));
    },
  );

  it("selects by predicate over regular files", async () => {
    const entry = await readTarGz(
      streamOf(buildTarGz(FILES), 64),
      (candidate) => candidate.size > 1000,
    );
    expect(entry.path).toBe("package/claude");
  });

  it("returns an empty entry", async () => {
    const entry = await readTarGz(streamOf(buildTarGz([{ path: "a", contents: "" }]), 64), "a");
    expect(entry.bytes).toHaveLength(0);
  });

  it("reads a path from a pax extended header", async () => {
    const path = `package/${"deep/".repeat(40)}claude`;
    const entry = await readTarGz(
      streamOf(buildTarGz([{ path, contents: "pax", pax: true }]), 33),
      path,
    );
    expect(text(entry.bytes)).toBe("pax");
  });

  it("reads a path from a GNU long-name entry", async () => {
    const path = `package/${"long/".repeat(40)}claude`;
    const entry = await readTarGz(
      streamOf(buildTarGz([{ path, contents: "gnu", gnuLongName: true }]), 33),
      path,
    );
    expect(text(entry.bytes)).toBe("gnu");
  });

  it("stops reading the source at the first match", async () => {
    const compressed = buildTarGz([
      ...FILES,
      {
        path: "package/after",
        contents: Uint8Array.from({ length: 200_000 }, (_, i) => (i * 7919) % 251),
      },
    ]);
    const chunk = 256;
    let pulled = 0;
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(compressed.subarray(pulled * chunk, (pulled + 1) * chunk));
        pulled += 1;
      },
    });
    await readTarGz(source, "package/claude");
    expect(pulled * chunk).toBeLessThan(compressed.length / 2);
  });

  it("keeps reading to the end of the source when told to drain", async () => {
    let pulled = 0;
    const compressed = buildTarGz(FILES);
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled * 16 >= compressed.length) {
          controller.close();

          return;
        }
        controller.enqueue(compressed.subarray(pulled * 16, (pulled + 1) * 16));
        pulled += 1;
      },
    });
    await readTarGz(source, "package/claude", { drain: true });
    expect(pulled * 16).toBeGreaterThanOrEqual(compressed.length);
  });

  it("reports progress against the stated total", async () => {
    const compressed = buildTarGz(FILES);
    const seen: [number, number | undefined][] = [];
    await readTarGz(streamOf(compressed, 100), "package/claude", {
      total: compressed.length,
      drain: true,
      onProgress: (read, total) => {
        seen.push([read, total]);
      },
    });
    expect(seen.length).toBeGreaterThan(1);
    expect(seen.at(-1)).toEqual([compressed.length, compressed.length]);
    expect(seen.map(([read]) => read)).toEqual(
      seen.map(([read]) => read).toSorted((a, b) => a - b),
    );
  });

  it("rejects a header whose checksum is wrong", async () => {
    const tar = buildTar(FILES);
    tar[0] = (tar[0] ?? 0) ^ 1;
    await expect(readTarGz(streamOf(gzipSync(tar), 64), "package/claude")).rejects.toThrow(
      TarCorruptError,
    );
  });

  it("rejects an entry larger than the bound before allocating it", async () => {
    await expect(
      readTarGz(streamOf(buildTarGz(FILES), 64), "package/claude", { maxEntryBytes: 10 }),
    ).rejects.toThrow(/over the limit/);
  });

  it("fails with TarEntryNotFoundError when the archive has no such entry", async () => {
    await expect(readTarGz(streamOf(buildTarGz(FILES), 64), "package/absent")).rejects.toThrow(
      TarEntryNotFoundError,
    );
  });

  it("fails with TarCorruptError when the stream ends inside an entry", async () => {
    const tar = buildTar(FILES);
    await expect(
      readTarGz(streamOf(gzipSync(tar.subarray(0, 700)), 64), "package/claude"),
    ).rejects.toThrow(TarCorruptError);
  });

  it("fails with TarCorruptError on data that is not gzip", async () => {
    await expect(
      readTarGz(streamOf(new TextEncoder().encode("plainly not gzip"), 4), "x"),
    ).rejects.toThrow(TarCorruptError);
  });

  it("propagates an error of the source stream", async () => {
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("connection reset"));
      },
    });
    await expect(readTarGz(source, "x")).rejects.toThrow("connection reset");
  });
});
