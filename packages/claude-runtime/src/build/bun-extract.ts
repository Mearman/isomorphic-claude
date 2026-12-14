/**
 * Reads the JavaScript modules out of a Bun standalone executable (`bun build --compile`), written with `Uint8Array` and `DataView` only so the same code runs in Node and in a browser page.
 *
 * Bun appends its `StandaloneModuleGraph` to the executable: in Mach-O inside the `__BUN` segment's `__bun` section, in ELF in a `.bun` section or as bytes appended after the program. Whichever way it is stored, the payload ends with an `Offsets` struct followed by the trailer `"\n---- Bun! ----\n"`, so the extractor locates the trailer and reads backwards from it.
 *
 * Payload layout (all integers little-endian), relative to the first byte of the payload:
 * - `byteCount` bytes of module strings and contents, then the module table.
 * - `Offsets` (32 bytes): `byte_count` u64, `modules_ptr` (offset u32, length u32), `entry_point_id` u32, `compile_exec_argv_ptr` (offset u32, length u32), `flags` u32.
 * - the 16-byte trailer.
 *
 * Module table: 52-byte records of six string pointers (offset u32, length u32: name, contents, sourcemap, bytecode, module info, original path) followed by four bytes (encoding, loader, module format, side). Every pointer is relative to the first byte of the payload.
 */

/** The bytes that end every Bun standalone payload. */
export const BUN_TRAILER = "\n---- Bun! ----\n";

/** How the module's source is to be loaded: Bun's `ModuleFormat` enum. */
export type BunModuleFormat = "none" | "esm" | "cjs";

/** A module embedded in a Bun executable. */
export interface BunModule {
  /** The module's path inside Bun's virtual file system, such as `/$bunfs/root/cli`. */
  readonly name: string;
  /** The module's contents, a view onto the executable's bytes rather than a copy. */
  readonly bytes: Uint8Array;
  /** Bun's `Loader` enum value of the module; its meaning is version-specific, so callers decide by file name. */
  readonly loader: number;
  /** The module format Bun recorded for the module. */
  readonly format: BunModuleFormat;
}

/** The embedded module graph of an executable. */
export interface BunGraph {
  /** Every embedded module, in table order. */
  readonly modules: readonly BunModule[];
  /** The index in `modules` of the program's entry point. */
  readonly entryPointId: number;
}

/** The failure of reading an executable that is not a recognisable Bun standalone executable. */
export class BunExtractError extends Error {
  override name = "BunExtractError";
}

/** Binary layout offsets for a supported Bun standalone module-graph version. */
export interface BunLayout {
  readonly name: string;
  readonly offsetsBytes: number;
  readonly modulesPtrOffset: number;
  readonly entryPointOffset: number;
  readonly recordBytes: number;
  readonly nameOffset: number;
  readonly contentsOffset: number;
  readonly flagsOffset: number;
  readonly loaderDelta: number;
  readonly formatDelta: number;
}

/** Supported Bun standalone module-graph binary layouts, checked newest first. */
export const BUN_LAYOUTS: readonly BunLayout[] = [
  {
    name: "52-byte module record",
    offsetsBytes: 32,
    modulesPtrOffset: 8,
    entryPointOffset: 16,
    recordBytes: 52,
    nameOffset: 0,
    contentsOffset: 8,
    flagsOffset: 48,
    loaderDelta: 1,
    formatDelta: 2,
  },
  {
    name: "36-byte module record",
    offsetsBytes: 32,
    modulesPtrOffset: 8,
    entryPointOffset: 16,
    recordBytes: 36,
    nameOffset: 0,
    contentsOffset: 8,
    flagsOffset: 32,
    loaderDelta: 1,
    formatDelta: 2,
  },
];

const U32_BYTES = 4;
const U64_BYTES = 8;
const TRAILER_BYTES = new TextEncoder().encode(BUN_TRAILER);
const FORMATS: readonly BunModuleFormat[] = ["none", "esm", "cjs"];
const BUNFS_PREFIX = "/$bunfs/";
const BUN_AOT_MAGIC = "BUNAOT01";
const BUN_AOT_BYTES = new TextEncoder().encode(BUN_AOT_MAGIC);
const AOT_HEADER_SCAN_LIMIT = 262_144;
const BUN_AOT_ERROR =
  "this release uses Bun AOT native compilation (BUNAOT01) with zero embedded JavaScript, so it cannot run in the browser on node-shims";

const MACHO_MAGIC_64 = 0xfeedfacf;
const MACHO_HEADER_BYTES = 32;
const MACHO_NCMDS = 16;
const LC_SEGMENT_64 = 0x19;
const SEGMENT_NAME_BYTES = 16;
const SEGMENT_NSECTS = 64;
const SEGMENT_HEADER_BYTES = 72;
const SECTION_BYTES = 80;
const SECTION_SEGNAME = 16;
const SECTION_SIZE = 40;
const SECTION_OFFSET = 48;
const FAT_MAGIC = 0xcafebabe;
const FAT_MAGIC_64 = 0xcafebabf;
const FAT_HEADER_BYTES = 8;
const FAT_ARCH_BYTES = 20;
const FAT_ARCH_OFFSET = 8;
const FAT_ARCH_SIZE = 12;
const FAT_ARCH_64_BYTES = 32;
const FAT_ARCH_64_SIZE = 16;
const BUN_SEGMENT = "__BUN";
const BUN_SECTION = "__bun";

const ELF_MAGIC = "\u007fELF";
const ELF_MAGIC_BYTES = 4;
const ELF_CLASS = 4;
const ELF_CLASS_64 = 2;
const ELF_DATA = 5;
const ELF_LITTLE_ENDIAN = 1;
const ELF_SHOFF = 40;
const ELF_SHENTSIZE = 58;
const ELF_SHNUM = 60;
const ELF_SHSTRNDX = 62;
const ELF_HEADER_BYTES = 64;
const SECTION_HEADER_NAME = 0;
const SECTION_HEADER_OFFSET = 24;
const SECTION_HEADER_SIZE = 32;
const SECTION_HEADER_MIN_BYTES = 40;
const ELF_BUN_SECTION = ".bun";

/** Whether `[offset, offset + length)` lies inside a buffer of `total` bytes, with no overflow. */
function inRange(total: number, offset: number, length: number): boolean {
  return (
    Number.isSafeInteger(offset) &&
    Number.isSafeInteger(length) &&
    offset >= 0 &&
    length >= 0 &&
    offset + length <= total
  );
}

/** Fails with `what` unless `[offset, offset + length)` lies inside a buffer of `total` bytes. */
function requireRange(total: number, offset: number, length: number, what: string): void {
  if (!inRange(total, offset, length)) {
    throw new BunExtractError(
      `${what} is out of range (offset ${String(offset)}, length ${String(length)}, available ${String(total)})`,
    );
  }
}

/** A view of `bytes` as a `DataView`, honouring the view's own offset. */
function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** A little-endian unsigned 64-bit integer as a number, failing when it exceeds the safe integer range. */
function readU64(view: DataView, offset: number, what: string): number {
  requireRange(view.byteLength, offset, U64_BYTES, what);
  const value = view.getBigUint64(offset, true);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new BunExtractError(`${what} does not fit a safe integer`);
  }

  return Number(value);
}

/** A NUL-terminated ASCII name read from a fixed-width field. */
function fixedName(bytes: Uint8Array, offset: number, width: number): string {
  const field = bytes.subarray(offset, offset + width);
  const end = field.indexOf(0);

  return new TextDecoder("latin1").decode(end === -1 ? field : field.subarray(0, end));
}

/** Whether the trailer ends exactly at `end`. */
function hasTrailerEndingAt(bytes: Uint8Array, end: number): boolean {
  const start = end - TRAILER_BYTES.length;
  if (start < 0 || end > bytes.length) {
    return false;
  }

  return TRAILER_BYTES.every((byte, index) => bytes[start + index] === byte);
}

/** Decoded graph together with the payload bounds needed for AOT checks. */
interface DecodedGraph {
  readonly graph: BunGraph;
  readonly base: number;
  readonly tableOffset: number;
}

/** Whether the first non-zero bytes in `[start, end)` start with Bun's AOT image magic (`BUNAOT01`). */
function hasBunAotHeader(bytes: Uint8Array, start: number, end: number): boolean {
  if (start < 0 || start >= end || end > bytes.length) {
    return false;
  }
  const scanLimit = Math.min(end, start + AOT_HEADER_SCAN_LIMIT);
  let cursor = start;
  while (cursor < scanLimit && bytes[cursor] === 0) {
    cursor += 1;
  }
  if (cursor + BUN_AOT_BYTES.length > end) {
    return false;
  }

  return BUN_AOT_BYTES.every((byte, index) => bytes[cursor + index] === byte);
}

/** Reads a module graph out of `bytes` under one candidate `layout`. */
function tryReadGraphWithLayout(
  bytes: Uint8Array,
  trailerEnd: number,
  layout: Readonly<BunLayout>,
): DecodedGraph {
  const offsetsStart = trailerEnd - TRAILER_BYTES.length - layout.offsetsBytes;
  requireRange(bytes.length, offsetsStart, layout.offsetsBytes, "the Offsets struct");
  const view = viewOf(bytes);
  const byteCount = readU64(view, offsetsStart, "the payload byte count");
  if (byteCount > offsetsStart) {
    throw new BunExtractError(
      `the payload byte count ${String(byteCount)} exceeds the ${String(offsetsStart)} bytes before the Offsets struct`,
    );
  }
  const base = offsetsStart - byteCount;
  const tableOffset = view.getUint32(offsetsStart + layout.modulesPtrOffset, true);
  const tableLength = view.getUint32(offsetsStart + layout.modulesPtrOffset + U32_BYTES, true);
  const entryPointId = view.getUint32(offsetsStart + layout.entryPointOffset, true);
  requireRange(byteCount, tableOffset, tableLength, "the module table");
  if (tableLength % layout.recordBytes !== 0) {
    throw new BunExtractError(
      `the module table is ${String(tableLength)} bytes, not a multiple of the ${String(layout.recordBytes)}-byte record of the supported layout`,
    );
  }
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const modules: BunModule[] = [];
  for (
    let record = base + tableOffset;
    record < base + tableOffset + tableLength;
    record += layout.recordBytes
  ) {
    const nameOffset = view.getUint32(record + layout.nameOffset, true);
    const nameLength = view.getUint32(record + layout.nameOffset + U32_BYTES, true);
    const contentsOffset = view.getUint32(record + layout.contentsOffset, true);
    const contentsLength = view.getUint32(record + layout.contentsOffset + U32_BYTES, true);
    requireRange(byteCount, nameOffset, nameLength, `module ${String(modules.length)} name`);
    requireRange(
      byteCount,
      contentsOffset,
      contentsLength,
      `module ${String(modules.length)} contents`,
    );
    const format = FORMATS[bytes[record + layout.flagsOffset + layout.formatDelta] ?? 0];
    if (format === undefined) {
      throw new BunExtractError(`module ${String(modules.length)} has an unknown module format`);
    }
    modules.push({
      name: decoder.decode(bytes.subarray(base + nameOffset, base + nameOffset + nameLength)),
      bytes: bytes.subarray(base + contentsOffset, base + contentsOffset + contentsLength),
      loader: bytes[record + layout.flagsOffset + layout.loaderDelta] ?? 0,
      format,
    });
  }
  if (entryPointId >= modules.length && modules.length > 0) {
    throw new BunExtractError(
      `the entry point id ${String(entryPointId)} is not a module of the graph`,
    );
  }

  return { graph: { modules, entryPointId }, base, tableOffset };
}

/** Throws {@link BunExtractError} when a section payload begins with the `BUNAOT01` header. */
function throwIfSectionAot(bytes: Uint8Array, trailerEnd: number, sectionStart?: number): void {
  if (sectionStart !== undefined && hasBunAotHeader(bytes, sectionStart + U64_BYTES, trailerEnd)) {
    throw new BunExtractError(BUN_AOT_ERROR);
  }
}

/** Decodes the module graph out of `bytes`, trying each layout in {@link BUN_LAYOUTS} while preserving the primary layout's diagnostics when none match. */
function decodeGraph(bytes: Uint8Array, trailerEnd: number, sectionStart?: number): DecodedGraph {
  if (!hasTrailerEndingAt(bytes, trailerEnd)) {
    throwIfSectionAot(bytes, trailerEnd, sectionStart);
    throw new BunExtractError("the Bun trailer is missing where the payload should end");
  }
  let primaryError: unknown;
  for (const [index, layout] of BUN_LAYOUTS.entries()) {
    try {
      const decoded = tryReadGraphWithLayout(bytes, trailerEnd, layout);
      if (
        index > 0 &&
        decoded.graph.modules.length > 0 &&
        !decoded.graph.modules.some((module) => module.name.startsWith(BUNFS_PREFIX))
      ) {
        continue;
      }

      return decoded;
    } catch (error) {
      primaryError ??= error;
    }
  }
  throwIfSectionAot(bytes, trailerEnd, sectionStart);
  throw primaryError;
}

/** Reads a module graph out of `bytes` and ensures it embeds JavaScript rather than an AOT-compiled native image or an empty entry module. */
function readGraph(bytes: Uint8Array, trailerEnd: number, sectionStart?: number): BunGraph {
  const decoded = decodeGraph(bytes, trailerEnd, sectionStart);
  if (hasBunAotHeader(bytes, decoded.base, decoded.base + decoded.tableOffset)) {
    throw new BunExtractError(BUN_AOT_ERROR);
  }
  const entry = decoded.graph.modules[decoded.graph.entryPointId];
  if (decoded.graph.modules.length > 0 && entry?.bytes.length === 0) {
    throw new BunExtractError(
      `the entry module ${entry.name} has zero bytes of embedded JavaScript (compiled or bytecode-only executables cannot run in the browser on node-shims)`,
    );
  }

  return decoded.graph;
}

/** The graph of one thin Mach-O image, found through its load commands to the `__BUN` segment's section. */
function readMachO(image: Uint8Array): BunGraph {
  const view = viewOf(image);
  requireRange(image.length, 0, MACHO_HEADER_BYTES, "the Mach-O header");
  const commandCount = view.getUint32(MACHO_NCMDS, true);
  let command = MACHO_HEADER_BYTES;
  for (let index = 0; index < commandCount; index += 1) {
    requireRange(image.length, command, 2 * U32_BYTES, `load command ${String(index)}`);
    const kind = view.getUint32(command, true);
    const size = view.getUint32(command + U32_BYTES, true);
    requireRange(image.length, command, size, `load command ${String(index)}`);
    if (kind === LC_SEGMENT_64 && size >= SEGMENT_HEADER_BYTES) {
      const segmentName = fixedName(image, command + 2 * U32_BYTES, SEGMENT_NAME_BYTES);
      const sectionCount = view.getUint32(command + SEGMENT_NSECTS, true);
      requireRange(
        size,
        SEGMENT_HEADER_BYTES,
        sectionCount * SECTION_BYTES,
        `the sections of ${segmentName}`,
      );
      for (let section = 0; section < sectionCount; section += 1) {
        const at = command + SEGMENT_HEADER_BYTES + section * SECTION_BYTES;
        if (
          segmentName === BUN_SEGMENT &&
          fixedName(image, at, SEGMENT_NAME_BYTES) === BUN_SECTION &&
          fixedName(image, at + SECTION_SEGNAME, SEGMENT_NAME_BYTES) === BUN_SEGMENT
        ) {
          const offset = view.getUint32(at + SECTION_OFFSET, true);
          const length = readU64(view, at + SECTION_SIZE, "the __BUN section size");
          requireRange(image.length, offset, length, "the __BUN section");

          return readGraph(image, offset + length, offset);
        }
      }
    }
    command += size;
  }

  throw new BunExtractError("the Mach-O image has no __BUN segment with a __bun section");
}

/** The thin images of a fat Mach-O file, with the slice bounds validated. */
function fatImages(binary: Uint8Array, wide: boolean): readonly Uint8Array[] {
  const view = viewOf(binary);
  const count = view.getUint32(U32_BYTES, false);
  const entryBytes = wide ? FAT_ARCH_64_BYTES : FAT_ARCH_BYTES;
  requireRange(binary.length, FAT_HEADER_BYTES, count * entryBytes, "the fat architecture table");
  const images: Uint8Array[] = [];
  for (let index = 0; index < count; index += 1) {
    const at = FAT_HEADER_BYTES + index * entryBytes;
    const offset = wide
      ? Number(view.getBigUint64(at + FAT_ARCH_OFFSET, false))
      : view.getUint32(at + FAT_ARCH_OFFSET, false);
    const size = wide
      ? Number(view.getBigUint64(at + FAT_ARCH_64_SIZE, false))
      : view.getUint32(at + FAT_ARCH_SIZE, false);
    requireRange(binary.length, offset, size, `fat slice ${String(index)}`);
    images.push(binary.subarray(offset, offset + size));
  }

  return images;
}

/** The `.bun` section bounds in an ELF file, or `undefined` when the file has no such section. */
function elfSection(binary: Uint8Array): { offset: number; size: number } | undefined {
  const view = viewOf(binary);
  const sectionTable = readU64(view, ELF_SHOFF, "the ELF section header table offset");
  const entrySize = view.getUint16(ELF_SHENTSIZE, true);
  const count = view.getUint16(ELF_SHNUM, true);
  const namesIndex = view.getUint16(ELF_SHSTRNDX, true);
  if (
    sectionTable === 0 ||
    count === 0 ||
    entrySize < SECTION_HEADER_MIN_BYTES ||
    namesIndex >= count
  ) {
    return undefined;
  }
  requireRange(binary.length, sectionTable, count * entrySize, "the ELF section header table");
  const namesHeader = sectionTable + namesIndex * entrySize;
  const namesOffset = readU64(
    view,
    namesHeader + SECTION_HEADER_OFFSET,
    "the section name table offset",
  );
  const namesSize = readU64(view, namesHeader + SECTION_HEADER_SIZE, "the section name table size");
  requireRange(binary.length, namesOffset, namesSize, "the section name table");
  const names = binary.subarray(namesOffset, namesOffset + namesSize);
  for (let index = 0; index < count; index += 1) {
    const header = sectionTable + index * entrySize;
    const nameAt = view.getUint32(header + SECTION_HEADER_NAME, true);
    if (
      nameAt < names.length &&
      fixedName(names, nameAt, names.length - nameAt) === ELF_BUN_SECTION
    ) {
      const offset = readU64(view, header + SECTION_HEADER_OFFSET, "the .bun section offset");
      const size = readU64(view, header + SECTION_HEADER_SIZE, "the .bun section size");
      requireRange(binary.length, offset, size, "the .bun section");

      return { offset, size };
    }
  }

  return undefined;
}

/** The graph of an ELF file: from its `.bun` section when it has one, else from the payload appended after the program (optionally followed by an eight-byte length). */
function readElf(binary: Uint8Array): BunGraph {
  if (binary[ELF_CLASS] !== ELF_CLASS_64 || binary[ELF_DATA] !== ELF_LITTLE_ENDIAN) {
    throw new BunExtractError("only 64-bit little-endian ELF files are supported");
  }
  requireRange(binary.length, 0, ELF_HEADER_BYTES, "the ELF header");
  const section = elfSection(binary);
  if (section !== undefined) {
    return readGraph(binary, section.offset + section.size, section.offset);
  }
  if (hasTrailerEndingAt(binary, binary.length)) {
    return readGraph(binary, binary.length);
  }
  if (hasTrailerEndingAt(binary, binary.length - U64_BYTES)) {
    return readGraph(binary, binary.length - U64_BYTES);
  }

  throw new BunExtractError("the ELF file has no .bun section and no Bun trailer at its end");
}

/** Whether `binary` starts with the four ELF magic bytes. */
function isElf(binary: Uint8Array): boolean {
  return new TextDecoder("latin1").decode(binary.subarray(0, ELF_MAGIC_BYTES)) === ELF_MAGIC;
}

/**
 * Reads the embedded module graph of a Bun standalone executable.
 * @param binary - The whole executable: a thin or fat 64-bit Mach-O, or a 64-bit little-endian ELF file.
 * @returns The modules in table order and the entry point's index. A module's bytes are views onto `binary`.
 * @throws BunExtractError when the file is not one of those formats, holds no Bun payload, ends it with an unknown trailer, uses a module table layout other than 52-byte or 36-byte records, has any offset outside the file, uses Bun AOT native compilation (`BUNAOT01`), or has a zero-byte entry module.
 */
export function extractBunGraph(binary: Uint8Array): BunGraph {
  if (binary.length < FAT_HEADER_BYTES) {
    throw new BunExtractError(
      `the file is too short to be an executable (${String(binary.length)} bytes)`,
    );
  }
  if (isElf(binary)) {
    return readElf(binary);
  }
  const view = viewOf(binary);
  const bigEndianMagic = view.getUint32(0, false);
  if (bigEndianMagic === FAT_MAGIC || bigEndianMagic === FAT_MAGIC_64) {
    const failures: string[] = [];
    for (const image of fatImages(binary, bigEndianMagic === FAT_MAGIC_64)) {
      try {
        return readMachO(image);
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error));
      }
    }
    throw new BunExtractError(
      `no slice of the fat Mach-O file holds a Bun payload (${failures.join("; ")})`,
    );
  }
  if (view.getUint32(0, true) === MACHO_MAGIC_64) {
    return readMachO(binary);
  }

  throw new BunExtractError("the file is not a 64-bit Mach-O, fat Mach-O or 64-bit ELF executable");
}

/**
 * Reads the modules embedded in a Bun standalone executable.
 * @param binary - The whole executable, as for `extractBunGraph`.
 * @returns Every embedded module, in table order.
 * @throws BunExtractError as `extractBunGraph` does.
 */
export function extractBunModules(binary: Uint8Array): readonly BunModule[] {
  return extractBunGraph(binary).modules;
}
