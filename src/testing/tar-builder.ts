import { gzipSync } from "fflate";

/** A file to put in a synthetic tar. */
export interface TarFile {
  /** The entry's path. */
  readonly path: string;
  /** The entry's contents; a string is encoded as UTF-8. */
  readonly contents: string | Uint8Array;
  /** Write the path in a pax extended header instead of the name field, as long paths need. */
  readonly pax?: boolean;
  /** Write the path in a GNU long-name entry. */
  readonly gnuLongName?: boolean;
}

const BLOCK = 512;
const NAME_AT = 0;
const NAME_LENGTH = 100;
const MODE_AT = 100;
const UID_AT = 108;
const GID_AT = 116;
const SIZE_AT = 124;
const SIZE_DIGITS = 11;
const MTIME_AT = 136;
const CHECKSUM_AT = 148;
const CHECKSUM_DIGITS = 6;
const TYPE_AT = 156;
const MAGIC_AT = 257;
const VERSION_AT = 263;
const OCTAL = 8;
const encoder = new TextEncoder();

/** Writes `text` into `block` at `at`. */
function put(block: Uint8Array, at: number, text: string): void {
  block.set(encoder.encode(text), at);
}

/** One header block, with a correct checksum. */
function header(path: string, size: number, type: string): Uint8Array {
  const block = new Uint8Array(BLOCK);
  put(block, NAME_AT, path.slice(0, NAME_LENGTH));
  put(block, MODE_AT, "0000644\0");
  put(block, UID_AT, "0000000\0");
  put(block, GID_AT, "0000000\0");
  put(block, SIZE_AT, `${size.toString(OCTAL).padStart(SIZE_DIGITS, "0")}\0`);
  put(block, MTIME_AT, "00000000000\0");
  put(block, CHECKSUM_AT, "        ");
  put(block, TYPE_AT, type);
  put(block, MAGIC_AT, "ustar\0");
  put(block, VERSION_AT, "00");
  const sum = block.reduce((total, byte) => total + byte, 0);
  put(block, CHECKSUM_AT, `${sum.toString(OCTAL).padStart(CHECKSUM_DIGITS, "0")}\0 `);

  return block;
}

/** A body padded to whole blocks. */
function padded(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(Math.ceil(bytes.length / BLOCK) * BLOCK);
  out.set(bytes);

  return out;
}

/** The pax record `"<length> path=<value>\n"`, whose length counts itself. */
function paxRecord(key: string, value: string): Uint8Array {
  const body = ` ${key}=${value}\n`;
  let length = encoder.encode(body).length + 1;
  while (encoder.encode(`${String(length)}${body}`).length !== length) {
    length += 1;
  }

  return encoder.encode(`${String(length)}${body}`);
}

/**
 * Builds an uncompressed tar of synthetic files.
 * @param files - The entries, in archive order.
 * @returns The tar's bytes, ending in the two zero blocks.
 */
export function buildTar(files: readonly TarFile[]): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const file of files) {
    const bytes = typeof file.contents === "string" ? encoder.encode(file.contents) : file.contents;
    if (file.pax === true) {
      const record = paxRecord("path", file.path);
      parts.push(header("pax", record.length, "x"), padded(record));
    }
    if (file.gnuLongName === true) {
      const name = encoder.encode(`${file.path}\0`);
      parts.push(header("././@LongLink", name.length, "L"), padded(name));
    }
    parts.push(header(file.path, bytes.length, "0"), padded(bytes));
  }
  parts.push(new Uint8Array(BLOCK * 2));
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }

  return out;
}

/**
 * Builds a gzipped tar of synthetic files.
 * @param files - The entries, in archive order.
 * @returns The `.tgz` bytes.
 */
export function buildTarGz(files: readonly TarFile[]): Uint8Array {
  return gzipSync(buildTar(files));
}
