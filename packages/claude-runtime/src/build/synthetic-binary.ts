/**
 * Builds tiny synthetic executables that hold a Bun standalone payload, in the layouts `extractBunModules` reads. They exist so tests and the in-browser "latest" mode's fixtures never need a real Claude Code binary: nothing here is derived from Claude Code.
 */
import { BUN_TRAILER } from "./bun-extract.ts";
import type { BunModuleFormat } from "./bun-extract.ts";

/** The executable layouts the builder can produce. */
export type SyntheticLayout =
  | "macho-arm64"
  | "macho-x64"
  | "macho-fat"
  | "macho-fat64"
  | "elf-appended"
  | "elf-appended-with-length"
  | "elf-section"
  | "elf-section-arm64"
  | "elf-section-siblings";

/** A module to embed. */
export interface SyntheticModule {
  /** The module's path inside Bun's virtual file system. */
  readonly name: string;
  /** The module's contents; a string is encoded as UTF-8. */
  readonly contents: string | Uint8Array;
  /** Bun's loader enum value; defaults to 1 (JavaScript). */
  readonly loader?: number;
  /** The module format; defaults to `esm`. */
  readonly format?: BunModuleFormat;
}

/** Options of `buildSyntheticBinary`. */
export interface SyntheticOptions {
  /** The layout to produce. */
  readonly layout: SyntheticLayout;
  /** The modules to embed, in table order. */
  readonly modules: readonly SyntheticModule[];
  /** The index of the entry module; defaults to 0. */
  readonly entryPointId?: number;
}

const RECORD_BYTES = 52;
const OFFSETS_BYTES = 32;
const FORMAT_CODES: Readonly<Record<BunModuleFormat, number>> = { none: 0, esm: 1, cjs: 2 };
const DEFAULT_LOADER = 1;
const NUL = 1;

const MACHO_MAGIC = 0xfeedfacf;
const CPU_TYPE_ARM64 = 0x0100000c;
const CPU_TYPE_X64 = 0x01000007;
const MACHO_HEADER_BYTES = 32;
const SEGMENT_COMMAND = 0x19;
const SEGMENT_HEADER_BYTES = 72;
const SECTION_BYTES = 80;
const NAME_BYTES = 16;
const FAT_MAGIC = 0xcafebabe;
const FAT_MAGIC_64 = 0xcafebabf;
const FAT_ALIGNMENT_LOG2 = 4;
const FAT_ALIGNMENT = 1 << FAT_ALIGNMENT_LOG2;
const SLICE_PADDING = 64;
const U16_BYTES = 2;
const U32_BYTES = 4;
const U64_BYTES = 8;

const FAT_HEADER_BYTES = 8;
const FAT_ARCH_BYTES = 20;
const FAT_ARCH_64_BYTES = 32;
const UNUSED_POINTER_COUNT = 3;
const UNUSED_POINTER_BYTES = UNUSED_POINTER_COUNT * U64_BYTES;

const ELF_HEADER_BYTES = 64;
const ELF_CLASS_64 = 2;
const ELF_LITTLE_ENDIAN = 1;
/** The ELF identification: magic, 64-bit class, little-endian data, version 1, System V ABI. */
const ELF_IDENT = new Uint8Array([
  ...new TextEncoder().encode("\u007fELF"),
  ELF_CLASS_64,
  ELF_LITTLE_ENDIAN,
  1,
  0,
]);

const ELF_MACHINE_X64 = 0x3e;
const ELF_MACHINE_ARM64 = 0xb7;
const ELF_SECTION_HEADER_FIXED = 40;
const ELF_SECTION_HEADER_BYTES = 64;
const ELF_PROGRAM = "synthetic program text";
/** The sections Bun puts beside `.bun` in its executables, whose names start with `.bun` too. */
const ELF_SIBLING_SECTIONS = [".bun_trim", ".bun_aot", ".bun_features", ".bun_builtins"] as const;
/** What a sibling section holds: bytes that are not a Bun payload, so reading one in place of `.bun` fails. */
const ELF_SIBLING_CONTENTS = new TextEncoder().encode("not a Bun payload");
const ELF_PROGBITS = 1;
const ELF_STRTAB = 3;

/** A growable little-endian byte writer. */
class Writer {
  readonly #chunks: Uint8Array[] = [];

  #length = 0;

  /** The number of bytes written so far. */
  get length(): number {
    return this.#length;
  }

  /** Appends raw bytes. */
  bytes(bytes: Uint8Array): void {
    this.#chunks.push(bytes);
    this.#length += bytes.length;
  }

  /** Appends `count` zero bytes. */
  zeros(count: number): void {
    this.bytes(new Uint8Array(count));
  }

  /** Appends an unsigned 8-bit integer. */
  u8(value: number): void {
    this.bytes(new Uint8Array([value]));
  }

  /** Appends an unsigned 16-bit integer, little-endian. */
  u16(value: number): void {
    const out = new Uint8Array(U16_BYTES);
    new DataView(out.buffer).setUint16(0, value, true);
    this.bytes(out);
  }

  /** Appends an unsigned 32-bit integer, little-endian unless `littleEndian` is false. */
  u32(value: number, littleEndian = true): void {
    const out = new Uint8Array(U32_BYTES);
    new DataView(out.buffer).setUint32(0, value, littleEndian);
    this.bytes(out);
  }

  /** Appends an unsigned 64-bit integer, little-endian unless `littleEndian` is false. */
  u64(value: number, littleEndian = true): void {
    const out = new Uint8Array(U64_BYTES);
    new DataView(out.buffer).setBigUint64(0, BigInt(value), littleEndian);
    this.bytes(out);
  }

  /** Appends a name padded with NULs to `width` bytes. */
  fixed(text: string, width: number): void {
    const out = new Uint8Array(width);
    out.set(new TextEncoder().encode(text));
    this.bytes(out);
  }

  /** Pads with zeros until the length is a multiple of `alignment`. */
  align(alignment: number): void {
    this.zeros((alignment - (this.#length % alignment)) % alignment);
  }

  /** All the bytes written, concatenated. */
  finish(): Uint8Array {
    const out = new Uint8Array(this.#length);
    let at = 0;
    for (const chunk of this.#chunks) {
      out.set(chunk, at);
      at += chunk.length;
    }

    return out;
  }
}

/** The Bun payload: strings and contents, module table, Offsets struct and trailer. */
function buildPayload(modules: readonly SyntheticModule[], entryPointId: number): Uint8Array {
  const encoder = new TextEncoder();
  const body = new Writer();
  const records = new Writer();
  for (const embedded of modules) {
    const name = encoder.encode(embedded.name);
    const contents =
      typeof embedded.contents === "string" ? encoder.encode(embedded.contents) : embedded.contents;
    const nameOffset = body.length;
    body.bytes(name);
    body.zeros(NUL);
    const contentsOffset = body.length;
    body.bytes(contents);
    body.zeros(NUL);
    records.u32(nameOffset);
    records.u32(name.length);
    records.u32(contentsOffset);
    records.u32(contents.length);
    records.zeros(UNUSED_POINTER_BYTES);
    records.u32(nameOffset);
    records.u32(name.length);
    records.u8(1);
    records.u8(embedded.loader ?? DEFAULT_LOADER);
    records.u8(FORMAT_CODES[embedded.format ?? "esm"]);
    records.u8(0);
  }
  const tableOffset = body.length;
  const table = records.finish();
  if (table.length !== modules.length * RECORD_BYTES) {
    throw new Error("a synthetic module record is not 52 bytes wide");
  }
  body.bytes(table);
  const byteCount = body.length;
  const payload = new Writer();
  payload.bytes(body.finish());
  payload.u64(byteCount);
  payload.u32(tableOffset);
  payload.u32(table.length);
  payload.u32(entryPointId);
  payload.u32(0);
  payload.u32(0);
  payload.u32(0);
  payload.bytes(new TextEncoder().encode(BUN_TRAILER));
  if (payload.length !== byteCount + OFFSETS_BYTES + BUN_TRAILER.length) {
    throw new Error("the synthetic payload has an unexpected length");
  }

  return payload.finish();
}

/** A thin Mach-O image whose `__BUN` segment's `__bun` section holds the length-prefixed payload. */
function buildMachO(payload: Uint8Array, cpuType: number): Uint8Array {
  const commandBytes = 2 * (SEGMENT_HEADER_BYTES + SECTION_BYTES);
  const writer = new Writer();
  writer.u32(MACHO_MAGIC);
  writer.u32(cpuType);
  writer.u32(0);
  writer.u32(2);
  writer.u32(2);
  writer.u32(commandBytes);
  writer.u32(0);
  writer.u32(0);
  const sectionOffset =
    Math.ceil((MACHO_HEADER_BYTES + commandBytes) / SLICE_PADDING) * SLICE_PADDING;
  const segment = (name: string, sectionName: string, offset: number, size: number): void => {
    writer.u32(SEGMENT_COMMAND);
    writer.u32(SEGMENT_HEADER_BYTES + SECTION_BYTES);
    writer.fixed(name, NAME_BYTES);
    writer.u64(0);
    writer.u64(size);
    writer.u64(offset);
    writer.u64(size);
    writer.u32(0);
    writer.u32(0);
    writer.u32(1);
    writer.u32(0);
    writer.fixed(sectionName, NAME_BYTES);
    writer.fixed(name, NAME_BYTES);
    writer.u64(0);
    writer.u64(size);
    writer.u32(offset);
    writer.zeros(SECTION_BYTES - 2 * NAME_BYTES - 2 * U64_BYTES - U32_BYTES);
  };
  segment("__TEXT", "__text", 0, sectionOffset);
  segment("__BUN", "__bun", sectionOffset, U64_BYTES + payload.length);
  writer.zeros(sectionOffset - writer.length);
  writer.u64(payload.length);
  writer.bytes(payload);

  return writer.finish();
}

/** A fat Mach-O file holding an arm64 and an x64 slice of the same payload. */
function buildFat(payload: Uint8Array, wide: boolean): Uint8Array {
  const slices = [
    { cpu: CPU_TYPE_ARM64, image: buildMachO(payload, CPU_TYPE_ARM64) },
    { cpu: CPU_TYPE_X64, image: buildMachO(payload, CPU_TYPE_X64) },
  ];
  const entryBytes = wide ? FAT_ARCH_64_BYTES : FAT_ARCH_BYTES;
  const body = new Writer();
  const table = new Writer();
  const firstOffset =
    Math.ceil((FAT_HEADER_BYTES + slices.length * entryBytes) / FAT_ALIGNMENT) * FAT_ALIGNMENT;
  body.zeros(firstOffset);
  for (const slice of slices) {
    body.align(FAT_ALIGNMENT);
    const offset = body.length;
    body.bytes(slice.image);
    table.u32(slice.cpu, false);
    table.u32(0, false);
    if (wide) {
      table.u64(offset, false);
      table.u64(slice.image.length, false);
    } else {
      table.u32(offset, false);
      table.u32(slice.image.length, false);
    }
    table.u32(FAT_ALIGNMENT_LOG2, false);
    if (wide) {
      table.u32(0, false);
    }
  }
  const out = body.finish();
  const header = new Writer();
  header.u32(wide ? FAT_MAGIC_64 : FAT_MAGIC, false);
  header.u32(slices.length, false);
  header.bytes(table.finish());
  out.set(header.finish());

  return out;
}

/** An ELF header for a 64-bit little-endian executable whose section header table is at `sectionTable`. */
function elfHeader(
  machine: number,
  sectionTable: number,
  sectionCount: number,
  namesIndex: number,
): Uint8Array {
  const writer = new Writer();
  writer.bytes(ELF_IDENT);
  writer.zeros(U64_BYTES);
  writer.u16(2);
  writer.u16(machine);
  writer.u32(1);
  writer.u64(0);
  writer.u64(0);
  writer.u64(sectionTable);
  writer.u32(0);
  writer.u16(ELF_HEADER_BYTES);
  writer.u16(0);
  writer.u16(0);
  writer.u16(sectionTable === 0 ? 0 : ELF_SECTION_HEADER_BYTES);
  writer.u16(sectionCount);
  writer.u16(namesIndex);

  return writer.finish();
}

/** An ELF file with the payload appended after the program text, optionally followed by an eight-byte length. */
function buildElfAppended(payload: Uint8Array, withLength: boolean): Uint8Array {
  const writer = new Writer();
  writer.bytes(elfHeader(ELF_MACHINE_X64, 0, 0, 0));
  writer.bytes(new TextEncoder().encode(ELF_PROGRAM));
  writer.bytes(payload);
  if (withLength) {
    writer.u64(payload.length);
  }

  return writer.finish();
}

/** The shape of an ELF file with a `.bun` section: its machine type and whether sibling `.bun_*` sections precede `.bun`. */
interface ElfSectionShape {
  readonly machine: number;
  readonly siblings: boolean;
}

/** An ELF file whose `.bun` section holds the length-prefixed payload, optionally after the sibling sections of a real Bun executable. */
function buildElfSection(payload: Uint8Array, shape: ElfSectionShape): Uint8Array {
  const sectionNames = [...(shape.siblings ? ELF_SIBLING_SECTIONS : []), ".bun", ".shstrtab"];
  const encoder = new TextEncoder();
  const nameOffsets: number[] = [];
  const nameBytes = new Writer();
  nameBytes.zeros(1);
  for (const name of sectionNames) {
    nameOffsets.push(nameBytes.length);
    nameBytes.bytes(encoder.encode(`${name}\0`));
  }
  const names = nameBytes.finish();
  const siblingCount = shape.siblings ? ELF_SIBLING_SECTIONS.length : 0;
  const siblingBytes = siblingCount * ELF_SIBLING_CONTENTS.length;
  const bunSize = U64_BYTES + payload.length;
  const bunOffset = ELF_HEADER_BYTES + siblingBytes;
  const namesOffset = bunOffset + bunSize;
  const tableOffset = namesOffset + names.length;
  const sectionCount = sectionNames.length + 1;
  const writer = new Writer();
  writer.bytes(elfHeader(shape.machine, tableOffset, sectionCount, sectionCount - 1));
  for (let index = 0; index < siblingCount; index += 1) {
    writer.bytes(ELF_SIBLING_CONTENTS);
  }
  writer.u64(payload.length);
  writer.bytes(payload);
  writer.bytes(names);
  const header = (name: number, kind: number, offset: number, size: number): void => {
    writer.u32(name);
    writer.u32(kind);
    writer.u64(0);
    writer.u64(0);
    writer.u64(offset);
    writer.u64(size);
    writer.zeros(ELF_SECTION_HEADER_BYTES - ELF_SECTION_HEADER_FIXED);
  };
  header(0, 0, 0, 0);
  for (let index = 0; index < siblingCount; index += 1) {
    header(
      nameOffsets[index] ?? 0,
      ELF_PROGBITS,
      ELF_HEADER_BYTES + index * ELF_SIBLING_CONTENTS.length,
      ELF_SIBLING_CONTENTS.length,
    );
  }
  header(nameOffsets[siblingCount] ?? 0, ELF_PROGBITS, bunOffset, bunSize);
  header(nameOffsets[siblingCount + 1] ?? 0, ELF_STRTAB, namesOffset, names.length);

  return writer.finish();
}

/**
 * Builds a synthetic executable holding a Bun standalone payload of `options.modules`.
 * @param options - The layout, the modules and the entry point.
 * @returns The executable's bytes, which `extractBunModules` reads back as the same modules.
 */
export function buildSyntheticBinary(options: SyntheticOptions): Uint8Array {
  const payload = buildPayload(options.modules, options.entryPointId ?? 0);
  const builders: Readonly<Record<SyntheticLayout, () => Uint8Array>> = {
    "macho-arm64": () => buildMachO(payload, CPU_TYPE_ARM64),
    "macho-x64": () => buildMachO(payload, CPU_TYPE_X64),
    "macho-fat": () => buildFat(payload, false),
    "macho-fat64": () => buildFat(payload, true),
    "elf-appended": () => buildElfAppended(payload, false),
    "elf-appended-with-length": () => buildElfAppended(payload, true),
    "elf-section": () => buildElfSection(payload, { machine: ELF_MACHINE_X64, siblings: false }),
    "elf-section-arm64": () =>
      buildElfSection(payload, { machine: ELF_MACHINE_ARM64, siblings: false }),
    "elf-section-siblings": () =>
      buildElfSection(payload, { machine: ELF_MACHINE_X64, siblings: true }),
  };

  return builders[options.layout]();
}
