import { crc32 } from "node:zlib";

/** The ZIP signatures, and the version and method every entry carries: version 2.0, stored without compression. */
const LOCAL_SIGNATURE = 0x04034b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const END_SIGNATURE = 0x06054b50;
const VERSION = 20;
const STORED = 0;

/** The byte offsets of the fields of each record, and the length of its fixed part. */
const LOCAL = {
  version: 4,
  method: 8,
  crc: 14,
  packed: 18,
  size: 22,
  nameLength: 26,
  fixed: 30,
} as const;
const CENTRAL = {
  made: 4,
  needed: 6,
  method: 10,
  crc: 16,
  packed: 20,
  size: 24,
  nameLength: 28,
  offset: 42,
  fixed: 46,
} as const;
const END = {
  entriesHere: 8,
  entries: 10,
  directorySize: 12,
  directoryOffset: 16,
  fixed: 22,
} as const;

/** The local file record of an entry: its header and name, ahead of the data. */
function localRecord(name: Buffer, data: Buffer, crc: number): Buffer {
  const record = Buffer.alloc(LOCAL.fixed + name.length);
  record.writeUInt32LE(LOCAL_SIGNATURE, 0);
  record.writeUInt16LE(VERSION, LOCAL.version);
  record.writeUInt16LE(STORED, LOCAL.method);
  record.writeUInt32LE(crc, LOCAL.crc);
  record.writeUInt32LE(data.length, LOCAL.packed);
  record.writeUInt32LE(data.length, LOCAL.size);
  record.writeUInt16LE(name.length, LOCAL.nameLength);
  name.copy(record, LOCAL.fixed);

  return record;
}

/** The central directory record of an entry, saying where its local record starts. */
function centralRecord(name: Buffer, data: Buffer, crc: number, offset: number): Buffer {
  const record = Buffer.alloc(CENTRAL.fixed + name.length);
  record.writeUInt32LE(CENTRAL_SIGNATURE, 0);
  record.writeUInt16LE(VERSION, CENTRAL.made);
  record.writeUInt16LE(VERSION, CENTRAL.needed);
  record.writeUInt16LE(STORED, CENTRAL.method);
  record.writeUInt32LE(crc, CENTRAL.crc);
  record.writeUInt32LE(data.length, CENTRAL.packed);
  record.writeUInt32LE(data.length, CENTRAL.size);
  record.writeUInt16LE(name.length, CENTRAL.nameLength);
  record.writeUInt32LE(offset, CENTRAL.offset);
  name.copy(record, CENTRAL.fixed);

  return record;
}

/** A ZIP archive holding `files` (path to text), each stored without compression. */
export function zipOf(files: Readonly<Record<string, string>>): Buffer {
  const parts: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [path, text] of Object.entries(files)) {
    const name = Buffer.from(path);
    const data = Buffer.from(text);
    const crc = crc32(data);
    const local = localRecord(name, data, crc);
    centrals.push(centralRecord(name, data, crc, offset));
    parts.push(local, data);
    offset += local.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(END.fixed);
  end.writeUInt32LE(END_SIGNATURE, 0);
  end.writeUInt16LE(centrals.length, END.entriesHere);
  end.writeUInt16LE(centrals.length, END.entries);
  end.writeUInt32LE(directory.length, END.directorySize);
  end.writeUInt32LE(offset, END.directoryOffset);

  return Buffer.concat([...parts, directory, end]);
}
