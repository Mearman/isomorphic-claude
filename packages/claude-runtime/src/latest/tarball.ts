/**
 * Reads one entry out of a gzipped tar as it streams in, so a 350 MB package never sits in memory: the stream is gunzipped chunk by chunk (fflate), tar headers are parsed (ustar, pax and GNU long names, each header's checksum verified) and only the wanted entry's bytes are kept.
 */
import { Gunzip } from "fflate";
import { z } from "zod";
import { messageOf } from "./errors.ts";

/** What a selector sees of each regular file entry. */
export interface TarEntryInfo {
  /** The entry's full path, with pax and GNU long names applied. */
  readonly path: string;
  /** The entry's size in bytes. */
  readonly size: number;
}

/** Picks the wanted entry: its exact path, or a predicate over each regular file. */
export type TarSelector = string | ((entry: TarEntryInfo) => boolean);

/** The entry `readTarGz` kept. */
export interface TarEntry extends TarEntryInfo {
  /** The entry's contents. */
  readonly bytes: Uint8Array;
}

/** Options of `readTarGz`. */
export interface ReadTarGzOptions {
  /** Called as compressed bytes are read, with the count so far and `total` when known. */
  readonly onProgress?: (read: number, total: number | undefined) => void;
  /** The compressed stream's length (the response's Content-Length), passed to `onProgress`. */
  readonly total?: number;
  /** Keep reading the source to its end after the match, discarding the bytes, so a wrapper that hashes the stream sees all of it. */
  readonly drain?: boolean;
  /** The largest entry accepted, so a header that lies about its size cannot ask for unbounded memory. */
  readonly maxEntryBytes?: number;
}

/** The archive is damaged: a bad checksum, an unreadable header, a gzip error or a stream that ends mid-entry. */
export class TarCorruptError extends Error {
  override name = "TarCorruptError";
}

/** The archive ended without an entry the selector accepted. */
export class TarEntryNotFoundError extends Error {
  override name = "TarEntryNotFoundError";
}

const KIBIBYTE = 1024;

/** The default bound on the kept entry: the Claude Code executable is a few hundred megabytes. */
export const DEFAULT_MAX_ENTRY_BYTES = KIBIBYTE * KIBIBYTE * KIBIBYTE;

const BLOCK = 512;
const MAX_META_BYTES = KIBIBYTE * KIBIBYTE;
const OCTAL = 8;
const NAME_AT = 0;
const NAME_LENGTH = 100;
const SIZE_AT = 124;
const SIZE_LENGTH = 12;
const CHECKSUM_AT = 148;
const CHECKSUM_LENGTH = 8;
const TYPE_AT = 156;
const MAGIC_AT = 257;
const MAGIC_LENGTH = 5;
const PREFIX_AT = 345;
const PREFIX_LENGTH = 155;
const SPACE = 0x20;
const NUL = 0;
const BASE_256_FLAG = 0x80;

const OctalField = z.string().regex(/^[0-7]*$/, "not an octal number");

/** Tar typeflags the parser distinguishes. */
const TYPE = {
  regular: "0",
  regularOld: "\0",
  pax: "x",
  paxGlobal: "g",
  gnuLongName: "L",
} as const;

const decoder = new TextDecoder();

/** A NUL- or space-terminated string field of a header. */
function field(block: Uint8Array, start: number, length: number): string {
  const bytes = block.subarray(start, start + length);
  const end = bytes.indexOf(NUL);

  return decoder.decode(end === -1 ? bytes : bytes.subarray(0, end));
}

/** An octal number field, or undefined when it is not one. */
function octal(block: Uint8Array, start: number, length: number): number | undefined {
  const parsed = OctalField.safeParse(field(block, start, length).trim());
  if (!parsed.success) {
    return undefined;
  }

  return parsed.data === "" ? 0 : Number.parseInt(parsed.data, OCTAL);
}

/** The header checksum: the sum of its bytes with the checksum field read as spaces. */
function checksumOf(block: Uint8Array): number {
  let sum = 0;
  for (const [index, byte] of block.entries()) {
    sum += index >= CHECKSUM_AT && index < CHECKSUM_AT + CHECKSUM_LENGTH ? SPACE : byte;
  }

  return sum;
}

/** Whether every byte of a block is zero, which marks the end of the archive. */
function isZeroBlock(block: Uint8Array): boolean {
  return block.every((byte) => byte === NUL);
}

/** The `path` and `size` records of a pax extended header. */
function parsePax(bytes: Uint8Array): { path?: string; size?: number } {
  const found: { path?: string; size?: number } = {};
  let at = 0;
  while (at < bytes.length) {
    const space = bytes.indexOf(SPACE, at);
    const length = Number.parseInt(decoder.decode(bytes.subarray(at, space)), 10);
    if (space === -1 || !Number.isInteger(length) || length <= 0 || at + length > bytes.length) {
      throw new TarCorruptError("a pax extended header record is malformed");
    }
    const record = decoder.decode(bytes.subarray(space + 1, at + length - 1));
    const equals = record.indexOf("=");
    const key = record.slice(0, equals);
    const value = record.slice(equals + 1);
    if (key === "path") {
      found.path = value;
    } else if (key === "size") {
      const size = Number.parseInt(value, 10);
      if (!Number.isInteger(size) || size < 0) {
        throw new TarCorruptError("a pax size record is not a number");
      }
      found.size = size;
    }
    at += length;
  }

  return found;
}

/** What the parser is doing with the bytes that arrive. */
type State =
  | { readonly kind: "header" }
  | { readonly kind: "skip"; remaining: number }
  | {
      readonly kind: "collect";
      readonly purpose: "pax" | "longname";
      readonly buffer: Uint8Array;
      filled: number;
      readonly padding: number;
    }
  | {
      readonly kind: "wanted";
      readonly entry: TarEntryInfo;
      readonly buffer: Uint8Array;
      filled: number;
      readonly padding: number;
    };

/** The incremental tar parser: `write` takes decompressed chunks; `found` holds the match once it is complete. */
class TarParser {
  found: TarEntry | undefined;

  ended = false;

  private state: State = { kind: "header" };

  private readonly header = new Uint8Array(BLOCK);

  private headerFilled = 0;

  private nextPath: string | undefined;

  private nextSize: number | undefined;

  private readonly matches: (entry: TarEntryInfo) => boolean;

  private readonly maxEntryBytes: number;

  constructor(selector: TarSelector, maxEntryBytes: number) {
    this.matches = typeof selector === "string" ? (entry) => entry.path === selector : selector;
    this.maxEntryBytes = maxEntryBytes;
  }

  /** Consumes a chunk; returns once the chunk is used up or the match is complete. */
  write(chunk: Uint8Array): void {
    let at = 0;
    while (at < chunk.length && this.found === undefined && !this.ended) {
      at += this.step(chunk.subarray(at));
    }
  }

  /** Handles the start of `data` in the current state and returns how many bytes it used. */
  private step(data: Uint8Array): number {
    const state = this.state;
    if (state.kind === "header") {
      return this.readHeader(data);
    }
    if (state.kind === "skip") {
      const used = Math.min(state.remaining, data.length);
      state.remaining -= used;
      if (state.remaining === 0) {
        this.state = { kind: "header" };
      }

      return used;
    }
    const used = Math.min(state.buffer.length - state.filled, data.length);
    state.buffer.set(data.subarray(0, used), state.filled);
    state.filled += used;
    if (state.filled === state.buffer.length) {
      this.finishBody(state);
    }

    return used;
  }

  /** Accumulates a header block and, when it is whole, acts on it. */
  private readHeader(data: Uint8Array): number {
    const used = Math.min(BLOCK - this.headerFilled, data.length);
    this.header.set(data.subarray(0, used), this.headerFilled);
    this.headerFilled += used;
    if (this.headerFilled === BLOCK) {
      this.headerFilled = 0;
      this.onHeader(this.header);
    }

    return used;
  }

  private onHeader(block: Uint8Array): void {
    if (isZeroBlock(block)) {
      this.ended = true;

      return;
    }
    const recorded = octal(block, CHECKSUM_AT, CHECKSUM_LENGTH);
    if (recorded === undefined || recorded !== checksumOf(block)) {
      throw new TarCorruptError("a tar header's checksum is wrong");
    }
    if ((block[SIZE_AT] ?? 0) >= BASE_256_FLAG) {
      throw new TarCorruptError("a tar entry's size is in base 256, which this reader rejects");
    }
    const headerSize = octal(block, SIZE_AT, SIZE_LENGTH);
    if (headerSize === undefined) {
      throw new TarCorruptError("a tar header's size is not an octal number");
    }
    const type = String.fromCharCode(block[TYPE_AT] ?? NUL);
    const size = this.nextSize ?? headerSize;
    if (type === TYPE.pax || type === TYPE.paxGlobal || type === TYPE.gnuLongName) {
      this.collectMeta(type, headerSize);

      return;
    }
    const path = this.nextPath ?? this.pathOf(block);
    this.nextPath = undefined;
    this.nextSize = undefined;
    const entry = { path, size };
    if ((type === TYPE.regular || type === TYPE.regularOld) && this.matches(entry)) {
      if (size > this.maxEntryBytes) {
        throw new TarCorruptError(
          `${path} claims ${String(size)} bytes, over the limit of ${String(this.maxEntryBytes)}`,
        );
      }
      const padding = (BLOCK - (size % BLOCK)) % BLOCK;
      if (size === 0) {
        this.found = { ...entry, bytes: new Uint8Array(0) };
      } else {
        this.state = { kind: "wanted", entry, buffer: new Uint8Array(size), filled: 0, padding };
      }

      return;
    }
    this.skip(size);
  }

  /** The path of an ordinary header: its name, preceded by the ustar prefix when there is one. */
  private pathOf(block: Uint8Array): string {
    const name = field(block, NAME_AT, NAME_LENGTH);
    const isUstar = field(block, MAGIC_AT, MAGIC_LENGTH) === "ustar";
    const prefix = isUstar ? field(block, PREFIX_AT, PREFIX_LENGTH) : "";

    return prefix === "" ? name : `${prefix}/${name}`;
  }

  /** Starts collecting a pax or GNU long-name body, or skips a global pax header. */
  private collectMeta(type: string, size: number): void {
    if (size > MAX_META_BYTES) {
      throw new TarCorruptError("a tar extended header is implausibly large");
    }
    const padding = (BLOCK - (size % BLOCK)) % BLOCK;
    if (type === TYPE.paxGlobal) {
      this.skip(size);

      return;
    }
    if (size === 0) {
      return;
    }
    this.state = {
      kind: "collect",
      purpose: type === TYPE.pax ? "pax" : "longname",
      buffer: new Uint8Array(size),
      filled: 0,
      padding,
    };
  }

  /** Skips a body and its padding to the next header. */
  private skip(size: number): void {
    const total = size + ((BLOCK - (size % BLOCK)) % BLOCK);
    this.state = total === 0 ? { kind: "header" } : { kind: "skip", remaining: total };
  }

  /** A collected body is complete: apply a meta header, or finish the wanted entry. */
  private finishBody(state: Extract<State, { kind: "collect" | "wanted" }>): void {
    if (state.kind === "wanted") {
      this.found = { ...state.entry, bytes: state.buffer };

      return;
    }
    if (state.purpose === "pax") {
      const records = parsePax(state.buffer);
      this.nextPath = records.path ?? this.nextPath;
      this.nextSize = records.size ?? this.nextSize;
    } else {
      this.nextPath = field(state.buffer, 0, state.buffer.length);
    }
    this.state =
      state.padding === 0 ? { kind: "header" } : { kind: "skip", remaining: state.padding };
  }
}

/** Reads `reader` chunk by chunk, sequentially, until the stream ends or `onChunk` returns false. */
async function pump(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  onChunk: (chunk: Uint8Array) => boolean,
): Promise<void> {
  const { done, value } = await reader.read();
  if (!done && onChunk(value)) {
    await pump(reader, onChunk);
  }
}

/**
 * Streams a gzipped tar and returns the first entry the selector accepts, keeping only that entry's bytes.
 * @param stream - The compressed archive, such as a fetch response's body.
 * @param selector - The entry's exact path (`package/claude`), or a predicate over each regular file.
 * @param options - Progress, the stream's total length, draining and the size bound.
 * @returns The entry's path, size and bytes.
 * @throws `TarCorruptError` when the gzip data or a header is damaged or the stream ends inside the archive, `TarEntryNotFoundError` when the archive holds no accepted entry; a stream error propagates.
 */
export async function readTarGz(
  stream: Readonly<ReadableStream<Uint8Array>>,
  selector: TarSelector,
  options: ReadTarGzOptions = {},
): Promise<TarEntry> {
  const parser = new TarParser(selector, options.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES);
  const gunzip = new Gunzip((chunk) => {
    parser.write(chunk);
  });
  const reader = stream.getReader();
  let read = 0;
  try {
    await pump(reader, (chunk) => {
      read += chunk.length;
      options.onProgress?.(read, options.total);
      if (parser.found === undefined && !parser.ended) {
        try {
          gunzip.push(chunk);
        } catch (error) {
          if (error instanceof TarCorruptError) {
            throw error;
          }
          throw new TarCorruptError(`the gzip data is damaged: ${messageOf(error)}`, {
            cause: error,
          });
        }
      }

      return options.drain === true || (parser.found === undefined && !parser.ended);
    });
  } finally {
    // Releases the connection when the read stopped early; a stream that already failed rejects its own cancel with that same error, which the caller has in hand.
    await reader.cancel().catch(() => undefined);
  }
  if (parser.found !== undefined) {
    return parser.found;
  }
  if (!parser.ended) {
    throw new TarCorruptError("the archive ends inside an entry");
  }
  throw new TarEntryNotFoundError("the archive holds no entry the selector accepts");
}
