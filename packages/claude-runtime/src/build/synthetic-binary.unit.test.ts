import { describe, expect, it } from "vitest";
import { BUN_TRAILER, BunExtractError, extractBunGraph, extractBunModules } from "./bun-extract.ts";
import { buildSyntheticBinary } from "./synthetic-binary.ts";
import type { SyntheticLayout, SyntheticModule } from "./synthetic-binary.ts";

const LAYOUTS: readonly SyntheticLayout[] = [
  "macho-arm64",
  "macho-x64",
  "macho-fat",
  "macho-fat64",
  "elf-appended",
  "elf-appended-with-length",
  "elf-section",
  "elf-section-arm64",
  "elf-section-siblings",
];

const BINARY_CONTENTS = new Uint8Array([0, 1, 2, 255, 254, 0, 7]);

const MODULES: readonly SyntheticModule[] = [
  { name: "/$bunfs/root/entry", contents: 'import "./dep.js";\nexport const x = "é";' },
  { name: "/$bunfs/root/dep.js", contents: "export default 1;", format: "cjs" },
  { name: "/$bunfs/root/readme.md", contents: "# text", loader: 13, format: "none" },
  { name: "/$bunfs/root/blob.zst", contents: BINARY_CONTENTS, loader: 5, format: "none" },
  { name: "/$bunfs/root/empty.js", contents: "" },
];

const TRAILER_BYTES = 16;
const OFFSETS_BYTES = 32;
const MODULES_OFFSET_FIELD = 8;
const MODULES_LENGTH_FIELD = 12;
const ENTRY_FIELD = 16;

/** The index of the Offsets struct in an image that ends with the payload. */
function offsetsAt(binary: Uint8Array): number {
  return binary.length - TRAILER_BYTES - OFFSETS_BYTES;
}

/** A copy of `binary` with the u32 at `index` replaced. */
function withU32(binary: Uint8Array, index: number, value: number): Uint8Array {
  const copy = binary.slice();
  new DataView(copy.buffer).setUint32(index, value, true);

  return copy;
}

/** The message of the error thrown by extracting `binary`. */
function failure(binary: Uint8Array): string {
  try {
    extractBunModules(binary);
  } catch (error) {
    expect(error).toBeInstanceOf(BunExtractError);

    return error instanceof Error ? error.message : "";
  }

  return "no error";
}

describe("buildSyntheticBinary and extractBunModules", () => {
  it.each(LAYOUTS)("round-trips the modules of the %s layout", (layout) => {
    const graph = extractBunGraph(
      buildSyntheticBinary({ layout, modules: MODULES, entryPointId: 1 }),
    );
    expect(graph.entryPointId).toBe(1);
    expect(
      graph.modules.map((module) => ({
        name: module.name,
        text: new TextDecoder().decode(module.bytes),
        loader: module.loader,
        format: module.format,
      })),
    ).toEqual(
      MODULES.map((module) => ({
        name: module.name,
        text:
          typeof module.contents === "string"
            ? module.contents
            : new TextDecoder().decode(module.contents),
        loader: module.loader ?? 1,
        format: module.format ?? "esm",
      })),
    );
  });

  it("reads a musl or glibc x64 or arm64 executable alike: its machine type and the sibling .bun_* sections beside .bun do not change what is read", () => {
    const expected = extractBunModules(
      buildSyntheticBinary({ layout: "elf-section", modules: MODULES }),
    ).map((module) => module.name);
    for (const layout of ["elf-section-arm64", "elf-section-siblings"] as const) {
      const header = buildSyntheticBinary({ layout, modules: MODULES });
      expect(extractBunModules(header).map((module) => module.name)).toEqual(expected);
    }
  });

  it("marks an arm64 ELF section layout with the AArch64 machine type", () => {
    const binary = buildSyntheticBinary({ layout: "elf-section-arm64", modules: MODULES });
    expect(new DataView(binary.buffer).getUint16(18, true)).toBe(0xb7);
  });

  it("returns binary contents byte for byte", () => {
    const modules = extractBunModules(
      buildSyntheticBinary({ layout: "macho-arm64", modules: MODULES }),
    );
    expect([...(modules[3]?.bytes ?? [])]).toEqual([...BINARY_CONTENTS]);
  });

  it("reads a payload holding no modules", () => {
    expect(
      extractBunModules(buildSyntheticBinary({ layout: "elf-appended", modules: [] })),
    ).toEqual([]);
  });

  describe("error paths", () => {
    const macho = buildSyntheticBinary({ layout: "macho-arm64", modules: MODULES });
    const elf = buildSyntheticBinary({ layout: "elf-appended", modules: MODULES });

    it("rejects a file too short to be an executable", () => {
      expect(failure(new Uint8Array(3))).toContain("too short");
    });

    it("rejects a file with an unknown magic number", () => {
      expect(failure(new Uint8Array(macho.length))).toContain("not a 64-bit Mach-O");
    });

    it("rejects a truncated Mach-O file", () => {
      expect(failure(macho.slice(0, macho.length - TRAILER_BYTES - 1))).toContain("out of range");
    });

    it("rejects a truncated ELF file with a missing trailer", () => {
      expect(failure(elf.slice(0, elf.length - 1))).toContain("no .bun section and no Bun trailer");
    });

    it("rejects a Mach-O image with no __BUN segment", () => {
      const copy = macho.slice();
      const at = new TextDecoder("latin1").decode(copy).indexOf("__BUN");
      copy[at + 4] = 0x58;
      expect(failure(copy)).toContain("no __BUN segment");
    });

    it("rejects an unknown trailer in a Mach-O image", () => {
      const copy = macho.slice();
      copy[copy.length - 2] = 0x21;
      expect(failure(copy)).toContain("trailer is missing");
    });

    it("rejects an unknown trailer in an ELF file", () => {
      const copy = elf.slice();
      copy[copy.length - 2] = 0x21;
      expect(failure(copy)).toContain("no .bun section and no Bun trailer");
    });

    it("rejects a module table that lies outside the payload", () => {
      const broken = withU32(elf, offsetsAt(elf) + MODULES_OFFSET_FIELD, elf.length);
      expect(failure(broken)).toContain("the module table is out of range");
    });

    it("rejects a payload byte count larger than the file", () => {
      const copy = elf.slice();
      copy[offsetsAt(elf) + 6] = 1;
      expect(failure(copy)).toContain("exceeds");
    });

    it("rejects a module table of an unsupported record width", () => {
      const length = new DataView(elf.buffer, elf.byteOffset).getUint32(
        offsetsAt(elf) + MODULES_LENGTH_FIELD,
        true,
      );
      expect(failure(withU32(elf, offsetsAt(elf) + MODULES_LENGTH_FIELD, length - 1))).toContain(
        "52-byte record",
      );
    });

    it("rejects a module whose contents point outside the payload", () => {
      const tableOffset = new DataView(elf.buffer, elf.byteOffset).getUint32(
        offsetsAt(elf) + MODULES_OFFSET_FIELD,
        true,
      );
      const base =
        offsetsAt(elf) - new DataView(elf.buffer, elf.byteOffset).getUint32(offsetsAt(elf), true);
      const contentsLength = base + tableOffset + 12;
      expect(failure(withU32(elf, contentsLength, elf.length))).toContain(
        "module 0 contents is out of range",
      );
    });

    it("rejects an entry point that is not a module", () => {
      expect(failure(withU32(elf, offsetsAt(elf) + ENTRY_FIELD, MODULES.length))).toContain(
        "entry point id",
      );
    });

    it("rejects a 32-bit ELF file", () => {
      const copy = elf.slice();
      copy[4] = 1;
      expect(failure(copy)).toContain("64-bit little-endian");
    });

    it("rejects a fat file whose slices hold no payload", () => {
      const fat = buildSyntheticBinary({ layout: "macho-fat", modules: MODULES });
      const copy = fat.slice();
      const text = new TextDecoder("latin1").decode(copy);
      for (let at = text.indexOf("__BUN"); at !== -1; at = text.indexOf("__BUN", at + 1)) {
        copy[at + 4] = 0x58;
      }
      expect(failure(copy)).toContain("no slice of the fat Mach-O file");
    });

    it("rejects a fat file whose slice lies outside the file", () => {
      const fat = buildSyntheticBinary({ layout: "macho-fat", modules: MODULES });
      expect(failure(fat.slice(0, 100))).toContain("out of range");
    });

    it("falls back to the legacy 36-byte module record layout when extracting", () => {
      const encoder = new TextEncoder();
      const nameBytes = encoder.encode("/$bunfs/root/legacy.js");
      const codeBytes = encoder.encode("export const legacy = true;");
      const trailer = encoder.encode(BUN_TRAILER);
      const headerPadding = 64;
      const stringsBytes = nameBytes.length + codeBytes.length;
      const recordBytes = 36;
      const byteCount = stringsBytes + recordBytes;
      const total = headerPadding + byteCount + OFFSETS_BYTES + trailer.length;
      const binary = new Uint8Array(total);
      binary.set(encoder.encode("\u007fELF"), 0);
      binary[4] = 2;
      binary[5] = 1;
      const view = new DataView(binary.buffer);
      binary.set(nameBytes, headerPadding);
      binary.set(codeBytes, headerPadding + nameBytes.length);
      const recordAt = headerPadding + stringsBytes;
      view.setUint32(recordAt, 0, true);
      view.setUint32(recordAt + 4, nameBytes.length, true);
      view.setUint32(recordAt + 8, nameBytes.length, true);
      view.setUint32(recordAt + 12, codeBytes.length, true);
      binary[recordAt + 33] = 1;
      binary[recordAt + 34] = 1;
      const offsetsPos = headerPadding + byteCount;
      view.setBigUint64(offsetsPos, BigInt(byteCount), true);
      view.setUint32(offsetsPos + MODULES_OFFSET_FIELD, stringsBytes, true);
      view.setUint32(offsetsPos + MODULES_LENGTH_FIELD, recordBytes, true);
      view.setUint32(offsetsPos + ENTRY_FIELD, 0, true);
      binary.set(trailer, offsetsPos + OFFSETS_BYTES);

      const graph = extractBunGraph(binary);
      expect(graph.entryPointId).toBe(0);
      expect(graph.modules.map((m) => m.name)).toEqual(["/$bunfs/root/legacy.js"]);
      expect(new TextDecoder().decode(graph.modules[0]?.bytes)).toBe("export const legacy = true;");
    });

    it("rejects an executable whose entry module has zero bytes of embedded JavaScript", () => {
      const zeroEntry = buildSyntheticBinary({
        layout: "elf-section",
        modules: [
          { name: "/$bunfs/root/cli", contents: "" },
          { name: "/$bunfs/root/readme.md", contents: "# doc", loader: 5, format: "none" },
        ],
      });
      const message = failure(zeroEntry);
      expect(message).toContain("/$bunfs/root/cli");
      expect(message).toContain("zero bytes of embedded JavaScript");
    });

    it.each(["elf-section", "macho-arm64"] as const)(
      "rejects a %s executable carrying a BUNAOT01 AOT payload",
      (layout) => {
        const encoder = new TextEncoder();
        const pad = new Uint8Array(16_376);
        const aot = encoder.encode("BUNAOT01nativecode");
        const cliName = encoder.encode("/$bunfs/root/cli");
        const nameOffset = pad.length + aot.length;
        const contentsOffset = nameOffset + cliName.length + 1;
        const tableOffset = contentsOffset + 1;
        const recordBytes = 52;
        const byteCount = tableOffset + recordBytes;
        const payload = new Uint8Array(byteCount + OFFSETS_BYTES + TRAILER_BYTES);
        payload.set(pad, 0);
        payload.set(aot, pad.length);
        payload.set(cliName, nameOffset);
        const view = new DataView(payload.buffer);
        view.setUint32(tableOffset, nameOffset, true);
        view.setUint32(tableOffset + 4, cliName.length, true);
        view.setUint32(tableOffset + 8, contentsOffset, true);
        view.setUint32(tableOffset + 12, 0, true);
        payload[tableOffset + 48] = 1;
        payload[tableOffset + 49] = 1;
        payload[tableOffset + 50] = 1;
        view.setBigUint64(byteCount, BigInt(byteCount), true);
        view.setUint32(byteCount + MODULES_OFFSET_FIELD, tableOffset, true);
        view.setUint32(byteCount + MODULES_LENGTH_FIELD, recordBytes, true);
        view.setUint32(byteCount + ENTRY_FIELD, 0, true);
        payload.set(encoder.encode(BUN_TRAILER), byteCount + OFFSETS_BYTES);

        const base = buildSyntheticBinary({ layout, modules: [] });
        const trailerPos = base.lastIndexOf(10);
        const sectionPrefixEnd = trailerPos + 1 - TRAILER_BYTES - OFFSETS_BYTES;
        const wrapped = new Uint8Array(
          sectionPrefixEnd + payload.length + (base.length - trailerPos - 1),
        );
        wrapped.set(base.subarray(0, sectionPrefixEnd), 0);
        wrapped.set(payload, sectionPrefixEnd);
        wrapped.set(base.subarray(trailerPos + 1), sectionPrefixEnd + payload.length);

        const wrappedView = new DataView(wrapped.buffer);
        if (layout === "macho-arm64") {
          const bunSectionSize = 8 + payload.length;
          const cmdStart = 32 + (72 + 80);
          wrappedView.setBigUint64(cmdStart + 24, BigInt(bunSectionSize), true);
          wrappedView.setBigUint64(cmdStart + 40, BigInt(bunSectionSize), true);
          wrappedView.setBigUint64(cmdStart + 72 + 40, BigInt(bunSectionSize), true);
          wrappedView.setBigUint64(sectionPrefixEnd - 8, BigInt(payload.length), true);
        } else {
          const shoff = Number(wrappedView.getBigUint64(40, true));
          const delta = payload.length - (OFFSETS_BYTES + TRAILER_BYTES);
          wrappedView.setBigUint64(40, BigInt(shoff + delta), true);
          const bunHeader = shoff + delta + 64;
          const strHeader = bunHeader + 64;
          wrappedView.setBigUint64(bunHeader + 32, BigInt(8 + payload.length), true);
          wrappedView.setBigUint64(
            strHeader + 24,
            BigInt(Number(wrappedView.getBigUint64(strHeader + 24, true)) + delta),
            true,
          );
          wrappedView.setBigUint64(sectionPrefixEnd - 8, BigInt(payload.length), true);
        }

        expect(failure(wrapped)).toContain("BUNAOT01");

        // Also ensure an AOT section without a valid trailer still fails with the BUNAOT01 message.
        wrapped[sectionPrefixEnd + payload.length - 2] = 0x21;
        expect(failure(wrapped)).toContain("BUNAOT01");
      },
    );

    it("does not falsely reject a JavaScript module whose source mentions BUNAOT01", () => {
      const binary = buildSyntheticBinary({
        layout: "elf-section",
        modules: [{ name: "/$bunfs/root/cli", contents: 'export const tag = "BUNAOT01";' }],
      });
      const graph = extractBunGraph(binary);
      expect(new TextDecoder().decode(graph.modules[0]?.bytes)).toContain("BUNAOT01");
    });
  });
});
