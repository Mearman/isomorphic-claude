import { crc32 } from "node:zlib";

/** The AWS event-stream string header value type, and the fixed parts of a message: the prelude (two lengths) and the two CRCs. */
const STRING_HEADER_TYPE = 7;
const PRELUDE_LENGTH = 8;
const CRC_LENGTH = 4;
/** A header's fixed bytes: the name length, the value type and the two-byte value length. */
const HEADER_FIXED = 4;
const VALUE_LENGTH_AT = 2;
const EVENT_STREAM_OVERHEAD = PRELUDE_LENGTH + 2 * CRC_LENGTH;

/** One header of an AWS event-stream message, a string value. */
function eventStreamHeader(name: string, value: string): Buffer {
  const key = Buffer.from(name);
  const content = Buffer.from(value);
  const out = Buffer.alloc(HEADER_FIXED + key.length + content.length);
  out.writeUInt8(key.length, 0);
  key.copy(out, 1);
  out.writeUInt8(STRING_HEADER_TYPE, 1 + key.length);
  out.writeUInt16BE(content.length, VALUE_LENGTH_AT + key.length);
  content.copy(out, HEADER_FIXED + key.length);

  return out;
}

/** One AWS event-stream message carrying `event` the way Bedrock does: the event as JSON, base64 in a `bytes` field of a `chunk`. */
export function eventStreamFrame(event: object): Buffer {
  const headers = Buffer.concat([
    eventStreamHeader(":event-type", "chunk"),
    eventStreamHeader(":content-type", "application/json"),
    eventStreamHeader(":message-type", "event"),
  ]);
  const payload = Buffer.from(
    JSON.stringify({ bytes: Buffer.from(JSON.stringify(event)).toString("base64") }),
  );
  const total = EVENT_STREAM_OVERHEAD + headers.length + payload.length;
  const out = Buffer.alloc(total);
  out.writeUInt32BE(total, 0);
  out.writeUInt32BE(headers.length, CRC_LENGTH);
  out.writeUInt32BE(crc32(out.subarray(0, PRELUDE_LENGTH)), PRELUDE_LENGTH);
  headers.copy(out, PRELUDE_LENGTH + CRC_LENGTH);
  payload.copy(out, PRELUDE_LENGTH + CRC_LENGTH + headers.length);
  out.writeUInt32BE(crc32(out.subarray(0, total - CRC_LENGTH)), total - CRC_LENGTH);

  return out;
}
