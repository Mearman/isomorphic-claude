/**
 * A WHATWG `WebSocket` client backed by a provider's `net` capability (`connect`, `read`, `write`, `close`), implementing RFC 6455 over TCP or TLS. It accepts Bun's options object `{ headers, protocols, tls }` as its second argument so connections that carry custom upgrade headers (such as Claude Code's IDE link) reach a server on the provider's machine.
 */
import { Buffer } from "buffer";
import type { TlsOptions } from "providers-contract/operations.ts";
import type { AsyncNet } from "providers-contract/provider.ts";
import { createHash } from "./crypto.ts";
import { tlsOptionsOf } from "./machine-fetch.ts";

/** RFC 6455 handshake GUID concatenated with `Sec-WebSocket-Key` to compute `Sec-WebSocket-Accept`. */
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

const WS_DEFAULT_PORT = 80;
const WSS_DEFAULT_PORT = 443;
const KEY_BYTES = 16;
const MASK_BYTES = 4;
const HTTP_SWITCHING_PROTOCOLS = 101;

const READY_CONNECTING = 0;
const READY_OPEN = 1;
const READY_CLOSING = 2;
const READY_CLOSED = 3;
type ReadyState =
  typeof READY_CONNECTING | typeof READY_OPEN | typeof READY_CLOSING | typeof READY_CLOSED;

const CLOSE_NORMAL = 1000;
const CLOSE_NO_STATUS = 1005;
const CLOSE_ABNORMAL = 1006;

const FIN_BIT = 0x80;
const MASK_BIT = 0x80;
const OPCODE_MASK = 0x0f;
const LENGTH_MASK = 0x7f;
const EXTENDED_LEN_16 = 126;
const EXTENDED_LEN_64 = 127;
const MAX_SMALL_PAYLOAD = 125;
const MAX_MEDIUM_PAYLOAD = 65_535;
const MIN_FRAME_HEADER = 2;
const EXT16_BYTES = 2;
const EXT64_BYTES = 8;
const CLOSE_CODE_BYTES = 2;

const OPCODE_CONTINUATION = 0x0;
const OPCODE_TEXT = 0x1;
const OPCODE_BINARY = 0x2;
const OPCODE_CLOSE = 0x8;
const OPCODE_PING = 0x9;
const OPCODE_PONG = 0xa;
const CONTROL_OPCODE_MIN = 0x8;

const FIRST_POLL_MS = 1;
const LONGEST_POLL_MS = 25;
const BACKOFF_FACTOR = 2;
const CLOSE_REPLY_WAIT_MS = 500;

const HEAD_END = "\r\n\r\n";
const LINE_END = "\r\n";

const HANDSHAKE_HEADERS = new Set([
  "host",
  "upgrade",
  "connection",
  "sec-websocket-key",
  "sec-websocket-version",
]);

/** Bun's WebSocket constructor options object: custom HTTP upgrade headers, subprotocols and TLS options. */
export interface MachineWebSocketOptions {
  readonly headers?: HeadersInit;
  readonly protocols?: string | readonly string[];
  readonly protocol?: string;
  readonly tls?: unknown;
}

/** A WebSocket constructor that also accepts Bun's options object as its second argument. */
export interface MachineWebSocketConstructor {
  readonly CONNECTING: typeof READY_CONNECTING;
  readonly OPEN: typeof READY_OPEN;
  readonly CLOSING: typeof READY_CLOSING;
  readonly CLOSED: typeof READY_CLOSED;
  readonly prototype: WebSocket;
  new (
    url: string | URL,
    protocolsOrOptions?: string | readonly string[] | Readonly<MachineWebSocketOptions>,
  ): WebSocket;
}

/** Parsed constructor second argument: subprotocols, custom headers and TLS options. */
interface ParsedOptions {
  readonly protocols: readonly string[];
  readonly headers: readonly [string, string][];
  readonly tls: TlsOptions | undefined;
}

/** Extracts a string list from a `string` or array option value. */
function stringList(value: unknown): string[] | undefined {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.map((entry) => String(entry));

  return undefined;
}

/** Extracts `[name, value]` pairs from `Headers`, an entry list, or a plain record. */
function parseHeadersInit(input: unknown): [string, string][] {
  const out: [string, string][] = [];
  if (input instanceof Headers) {
    for (const [name, value] of input.entries()) out.push([name, value]);

    return out;
  }
  if (Array.isArray(input)) {
    for (const pair of input) {
      if (Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "string") {
        out.push([pair[0], pair[1]]);
      }
    }

    return out;
  }
  if (typeof input === "object" && input !== null) {
    for (const [name, value] of Object.entries(input)) {
      if (typeof value === "string") out.push([name, value]);
    }
  }

  return out;
}

/** Parses either standard `protocols` (string or list) or Bun's `{ headers, protocols, tls }` object. */
function parseOptions(
  second?: string | readonly string[] | Readonly<MachineWebSocketOptions>,
): ParsedOptions {
  if (second === undefined) return { protocols: [], headers: [], tls: undefined };
  const direct = stringList(second);
  if (direct !== undefined) return { protocols: direct, headers: [], tls: undefined };
  if (typeof second !== "object") return { protocols: [], headers: [], tls: undefined };
  const protocols =
    stringList(Reflect.get(second, "protocols")) ??
    stringList(Reflect.get(second, "protocol")) ??
    [];
  const headers = parseHeadersInit(Reflect.get(second, "headers"));

  return { protocols, headers, tls: tlsOptionsOf(Reflect.get(second, "tls")) };
}

/** Resolves after `ms` milliseconds. */
async function pause(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Returns `count` cryptographically random bytes. */
function randomBytes(count: number): Uint8Array {
  const out = new Uint8Array(count);
  globalThis.crypto.getRandomValues(out);

  return out;
}

/** Builds a masked RFC 6455 client frame. */
function encodeClientFrame(opcode: number, payload: Uint8Array): Uint8Array<ArrayBuffer> {
  const length = payload.length;
  const headerLength =
    MIN_FRAME_HEADER +
    (length > MAX_MEDIUM_PAYLOAD ? EXT64_BYTES : length > MAX_SMALL_PAYLOAD ? EXT16_BYTES : 0);
  const frame = new Uint8Array(headerLength + MASK_BYTES + length);
  frame[0] = FIN_BIT | (opcode & OPCODE_MASK);
  let offset = MIN_FRAME_HEADER;
  if (length <= MAX_SMALL_PAYLOAD) {
    frame[1] = MASK_BIT | length;
  } else if (length <= MAX_MEDIUM_PAYLOAD) {
    frame[1] = MASK_BIT | EXTENDED_LEN_16;
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    view.setUint16(offset, length, false);
    offset += EXT16_BYTES;
  } else {
    frame[1] = MASK_BIT | EXTENDED_LEN_64;
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    view.setBigUint64(offset, BigInt(length), false);
    offset += EXT64_BYTES;
  }
  const mask = randomBytes(MASK_BYTES);
  frame.set(mask, offset);
  offset += MASK_BYTES;
  for (let i = 0; i < length; i += 1) {
    frame[offset + i] = (payload[i] ?? 0) ^ (mask[i % MASK_BYTES] ?? 0);
  }

  return frame;
}

/** One decoded RFC 6455 frame and the unconsumed tail bytes. */
interface DecodedFrame {
  readonly fin: boolean;
  readonly opcode: number;
  readonly payload: Uint8Array;
  readonly rest: Buffer;
}

/** Decodes one frame from `buffer`, or returns undefined when more bytes are needed. */
function decodeFrame(buffer: Buffer): DecodedFrame | undefined {
  if (buffer.length < MIN_FRAME_HEADER) return undefined;
  const b0 = buffer[0] ?? 0;
  const b1 = buffer[1] ?? 0;
  const fin = (b0 & FIN_BIT) !== 0;
  const opcode = b0 & OPCODE_MASK;
  const masked = (b1 & MASK_BIT) !== 0;
  let length = b1 & LENGTH_MASK;
  let offset = MIN_FRAME_HEADER;
  if (length === EXTENDED_LEN_16) {
    if (buffer.length < offset + EXT16_BYTES) return undefined;
    length = buffer.readUInt16BE(offset);
    offset += EXT16_BYTES;
  } else if (length === EXTENDED_LEN_64) {
    if (buffer.length < offset + EXT64_BYTES) return undefined;
    length = Number(buffer.readBigUInt64BE(offset));
    offset += EXT64_BYTES;
  }
  const maskLen = masked ? MASK_BYTES : 0;
  if (buffer.length < offset + maskLen + length) return undefined;
  const mask = masked ? buffer.subarray(offset, offset + MASK_BYTES) : undefined;
  offset += maskLen;
  const payload = Uint8Array.from(buffer.subarray(offset, offset + length));
  if (mask !== undefined) {
    for (let i = 0; i < payload.length; i += 1) {
      payload[i] = (payload[i] ?? 0) ^ (mask[i % MASK_BYTES] ?? 0);
    }
  }

  return { fin, opcode, payload, rest: buffer.subarray(offset + length) };
}

/** Whether `event` carries `CloseEvent` fields. */
function isCloseEvent(event: Event): event is CloseEvent {
  return (
    (typeof CloseEvent === "function" && event instanceof CloseEvent) ||
    ("code" in event && "reason" in event && "wasClean" in event)
  );
}

/** Builds a CloseEvent, falling back to a plain Event with close fields where CloseEvent is absent. */
function makeCloseEvent(code: number, reason: string, wasClean: boolean): CloseEvent {
  if (typeof CloseEvent === "function") {
    return new CloseEvent("close", { code, reason, wasClean });
  }
  const event = new Event("close");
  Object.defineProperties(event, {
    code: { value: code },
    reason: { value: reason },
    wasClean: { value: wasClean },
  });
  if (!isCloseEvent(event)) throw new Error("failed to construct close event");

  return event;
}

/** Converts synchronous WebSocket send payload to an opcode and byte slice. */
function syncPayloadOf(data: string | ArrayBufferLike | ArrayBufferView): {
  opcode: number;
  bytes: Uint8Array;
} {
  if (typeof data === "string") {
    return { opcode: OPCODE_TEXT, bytes: new TextEncoder().encode(data) };
  }
  if (ArrayBuffer.isView(data)) {
    return {
      opcode: OPCODE_BINARY,
      bytes: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    };
  }

  return { opcode: OPCODE_BINARY, bytes: new Uint8Array(data) };
}

/** Parses an HTTP/1.1 upgrade response head into status and lowercase headers. */
function parseUpgradeHead(head: string): { status: number; headers: Map<string, string> } {
  const [statusLine = "", ...lines] = head.split(LINE_END);
  const [, code = "0"] = statusLine.split(" ");
  const headers = new Map<string, string>();
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    const existing = headers.get(name);
    headers.set(name, existing === undefined ? value : `${existing}, ${value}`);
  }

  return { status: Number(code), headers };
}

/** Validates an HTTP/1.1 101 Switching Protocols response and returns the negotiated subprotocol, or undefined on failure. */
function verifyUpgradeHead(headText: string, expectedAccept: string): string | undefined {
  const { status, headers } = parseUpgradeHead(headText);
  const accept = headers.get("sec-websocket-accept");
  const upgrade = headers.get("upgrade")?.toLowerCase();
  if (status !== HTTP_SWITCHING_PROTOCOLS || upgrade !== "websocket" || accept !== expectedAccept) {
    return undefined;
  }

  return headers.get("sec-websocket-protocol") ?? "";
}

/** Encodes a close frame payload containing optional status code and UTF-8 reason. */
function closePayload(code?: number, reason?: string): Uint8Array {
  if (code === undefined) return new Uint8Array(0);
  const reasonBytes = reason === undefined ? new Uint8Array(0) : new TextEncoder().encode(reason);
  const bytes = new Uint8Array(CLOSE_CODE_BYTES + reasonBytes.length);
  new DataView(bytes.buffer).setUint16(0, code, false);
  bytes.set(reasonBytes, CLOSE_CODE_BYTES);

  return bytes;
}

type EventHandler = WebSocket["onopen"];
type MessageHandler = WebSocket["onmessage"];
type CloseHandler = WebSocket["onclose"];

/** State passed across recursive reads in `#readLoop`. */
interface ReadProgress {
  readonly cursor: number;
  readonly buffer: Buffer;
  readonly upgraded: boolean;
  readonly delay: number;
}

/**
 * Returns a `WebSocket` constructor that opens every connection through `net` (`provider.net.connect`).
 */
export function machineWebSocket(net: Readonly<AsyncNet>): MachineWebSocketConstructor {
  class MachineWebSocket extends EventTarget implements WebSocket {
    static readonly CONNECTING = READY_CONNECTING;

    static readonly OPEN = READY_OPEN;

    static readonly CLOSING = READY_CLOSING;

    static readonly CLOSED = READY_CLOSED;

    readonly CONNECTING = READY_CONNECTING;

    readonly OPEN = READY_OPEN;

    readonly CLOSING = READY_CLOSING;

    readonly CLOSED = READY_CLOSED;

    readonly url: string;

    readonly extensions = "";

    binaryType: BinaryType = "blob";

    #readyState: ReadyState = READY_CONNECTING;

    #protocol = "";

    #bufferedAmount = 0;

    #id: string | undefined;

    #sentClose = false;

    #echoingClose = false;

    #aborted = false;

    #closeTimer: ReturnType<typeof setTimeout> | undefined;

    #writeChain: Promise<void> = Promise.resolve();

    #fragmentOpcode: number | undefined;

    #fragments: Uint8Array[] = [];

    #onopen: EventHandler = null;

    #onopenEntry: EventListenerObject | null = null;

    #onmessage: MessageHandler = null;

    #onmessageEntry: EventListenerObject | null = null;

    #onerror: EventHandler = null;

    #onerrorEntry: EventListenerObject | null = null;

    #onclose: CloseHandler = null;

    #oncloseEntry: EventListenerObject | null = null;

    readonly #origin: string;

    constructor(
      address: string | URL,
      protocolsOrOptions?: string | readonly string[] | Readonly<MachineWebSocketOptions>,
    ) {
      super();
      let parsed: URL;
      try {
        parsed = address instanceof URL ? new URL(address.href) : new URL(address);
      } catch {
        throw new DOMException(`The URL '${String(address)}' is invalid.`, "SyntaxError");
      }
      if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
        throw new DOMException(
          `The URL's scheme must be either 'ws' or 'wss'. '${parsed.protocol}' is not allowed.`,
          "SyntaxError",
        );
      }
      this.url = parsed.href;
      this.#origin = parsed.origin;
      const options = parseOptions(protocolsOrOptions);
      void this.#connect(parsed, options);
    }

    get readyState(): ReadyState {
      return this.#readyState;
    }

    get protocol(): string {
      return this.#protocol;
    }

    get bufferedAmount(): number {
      return this.#bufferedAmount;
    }

    get onopen(): EventHandler {
      return this.#onopen;
    }

    set onopen(handler: EventHandler) {
      if (this.#onopenEntry !== null) {
        this.removeEventListener("open", this.#onopenEntry);
        this.#onopenEntry = null;
      }
      this.#onopen = handler;
      if (handler !== null) {
        const entry: EventListenerObject = {
          handleEvent: (event) => {
            handler.call(this, event);
          },
        };
        this.#onopenEntry = entry;
        this.addEventListener("open", entry);
      }
    }

    get onmessage(): MessageHandler {
      return this.#onmessage;
    }

    set onmessage(handler: MessageHandler) {
      if (this.#onmessageEntry !== null) {
        this.removeEventListener("message", this.#onmessageEntry);
        this.#onmessageEntry = null;
      }
      this.#onmessage = handler;
      if (handler !== null) {
        const entry: EventListenerObject = {
          handleEvent: (event) => {
            if (event instanceof MessageEvent) handler.call(this, event);
          },
        };
        this.#onmessageEntry = entry;
        this.addEventListener("message", entry);
      }
    }

    get onerror(): EventHandler {
      return this.#onerror;
    }

    set onerror(handler: EventHandler) {
      if (this.#onerrorEntry !== null) {
        this.removeEventListener("error", this.#onerrorEntry);
        this.#onerrorEntry = null;
      }
      this.#onerror = handler;
      if (handler !== null) {
        const entry: EventListenerObject = {
          handleEvent: (event) => {
            handler.call(this, event);
          },
        };
        this.#onerrorEntry = entry;
        this.addEventListener("error", entry);
      }
    }

    get onclose(): CloseHandler {
      return this.#onclose;
    }

    set onclose(handler: CloseHandler) {
      if (this.#oncloseEntry !== null) {
        this.removeEventListener("close", this.#oncloseEntry);
        this.#oncloseEntry = null;
      }
      this.#onclose = handler;
      if (handler !== null) {
        const entry: EventListenerObject = {
          handleEvent: (event) => {
            if (isCloseEvent(event)) handler.call(this, event);
          },
        };
        this.#oncloseEntry = entry;
        this.addEventListener("close", entry);
      }
    }

    send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
      if (this.#readyState === READY_CONNECTING) {
        throw new DOMException("Still in CONNECTING state.", "InvalidStateError");
      }
      if (this.#readyState !== READY_OPEN) return;
      if (data instanceof Blob) {
        this.#queueBlob(data);

        return;
      }
      const { opcode, bytes } = syncPayloadOf(data);
      const frame = encodeClientFrame(opcode, bytes);
      this.#bufferedAmount += frame.length;
      this.#queueWrite(frame, () => {
        this.#bufferedAmount = Math.max(0, this.#bufferedAmount - frame.length);
      });
    }

    close(code?: number, reason?: string): void {
      if (this.#readyState === READY_CLOSING || this.#readyState === READY_CLOSED) return;
      if (this.#readyState === READY_CONNECTING) {
        this.#aborted = true;
        this.#readyState = READY_CLOSING;
        queueMicrotask(() => {
          this.#finishClose(CLOSE_ABNORMAL, "", false);
        });

        return;
      }
      this.#readyState = READY_CLOSING;
      if (!this.#sentClose) {
        this.#sentClose = true;
        const payload = closePayload(code ?? CLOSE_NORMAL, reason);
        this.#queueWrite(encodeClientFrame(OPCODE_CLOSE, payload));
      }
      this.#closeTimer = setTimeout(() => {
        if (this.#readyState !== READY_CLOSED) {
          this.#finishClose(code ?? CLOSE_NORMAL, reason ?? "", false);
        }
      }, CLOSE_REPLY_WAIT_MS);
    }

    /** Reads connection flags through a method so TypeScript does not narrow them across `await`. */
    #isStopped(): boolean {
      return this.#aborted || this.#readyState === READY_CLOSED;
    }

    #queueBlob(blob: Readonly<Blob>): void {
      const id = this.#id;
      if (id === undefined) return;
      const estimatedSize = blob.size;
      this.#bufferedAmount += estimatedSize;
      this.#writeChain = this.#writeChain
        .then(async () => {
          if (this.#isStopped()) {
            this.#bufferedAmount = Math.max(0, this.#bufferedAmount - estimatedSize);

            return;
          }
          const bytes = new Uint8Array(await blob.arrayBuffer());
          if (this.#isStopped()) {
            this.#bufferedAmount = Math.max(0, this.#bufferedAmount - estimatedSize);

            return;
          }
          const frame = encodeClientFrame(OPCODE_BINARY, bytes);
          this.#bufferedAmount += frame.length - estimatedSize;
          try {
            await net.write({ id, data: frame, end: false });
          } finally {
            this.#bufferedAmount = Math.max(0, this.#bufferedAmount - frame.length);
          }
        })
        .catch(() => {
          this.#bufferedAmount = Math.max(0, this.#bufferedAmount - estimatedSize);
        });
    }

    #queueWrite(frame: Uint8Array<ArrayBuffer>, after?: () => void, end = false): void {
      const id = this.#id;
      if (id === undefined) return;
      this.#writeChain = this.#writeChain
        .then(async () => {
          if (this.#isStopped()) return;
          await net.write({ id, data: frame, end });
        })
        .catch(() => undefined)
        .finally(() => {
          after?.();
        });
    }

    #closeConnection(): void {
      clearTimeout(this.#closeTimer);
      this.#closeTimer = undefined;
      const id = this.#id;
      this.#id = undefined;
      if (id !== undefined) void net.close({ id }).catch(() => undefined);
    }

    #fail(): void {
      if (this.#readyState === READY_CLOSED) return;
      this.#closeConnection();
      this.#readyState = READY_CLOSED;
      this.dispatchEvent(new Event("error"));
      this.dispatchEvent(makeCloseEvent(CLOSE_ABNORMAL, "", false));
    }

    #finishClose(code: number, reason: string, wasClean: boolean): void {
      if (this.#readyState === READY_CLOSED) return;
      this.#closeConnection();
      this.#readyState = READY_CLOSED;
      this.dispatchEvent(makeCloseEvent(code, reason, wasClean));
    }

    async #waitOpen(id: string, cursor = 0, delay = FIRST_POLL_MS): Promise<number | undefined> {
      if (this.#isStopped()) return undefined;
      const read = await net.read({ id, cursor }).catch(() => undefined);
      if (read === undefined) return undefined;
      if (read.error !== null || read.state === "closed") {
        return undefined;
      }
      if (read.state === "open") return read.cursor;
      await pause(delay);

      return this.#waitOpen(id, read.cursor, Math.min(delay * BACKOFF_FACTOR, LONGEST_POLL_MS));
    }

    async #connect(parsed: Readonly<URL>, options: Readonly<ParsedOptions>): Promise<void> {
      const secure = parsed.protocol === "wss:";
      const port =
        parsed.port === "" ? (secure ? WSS_DEFAULT_PORT : WS_DEFAULT_PORT) : Number(parsed.port);
      const host = parsed.hostname.replace(/^\[(.*)\]$/u, "$1");
      let id: string;
      try {
        const opened = await net.connect({
          target: { kind: "tcp", host, port },
          ...(secure ? { tls: options.tls ?? {} } : {}),
        });
        id = opened.id;
      } catch {
        if (!this.#aborted) this.#fail();

        return;
      }
      if (this.#isStopped()) {
        void net.close({ id }).catch(() => undefined);

        return;
      }
      this.#id = id;
      const openCursor = await this.#waitOpen(id);
      if (this.#isStopped()) {
        this.#closeConnection();

        return;
      }
      if (openCursor === undefined) {
        this.#fail();

        return;
      }
      const key = Buffer.from(randomBytes(KEY_BYTES)).toString("base64");
      const expectedAccept = String(
        createHash("sha1")
          .update(key + WS_GUID)
          .digest("base64"),
      );
      const pathAndQuery = `${parsed.pathname}${parsed.search}` || "/";
      const extraHeaders = options.headers
        .filter(([name]) => {
          const lower = name.toLowerCase();

          return (
            !HANDSHAKE_HEADERS.has(lower) &&
            (options.protocols.length === 0 || lower !== "sec-websocket-protocol")
          );
        })
        .map(([name, value]) => `${name}: ${value}`);
      const requestLines = [
        `GET ${pathAndQuery} HTTP/1.1`,
        `Host: ${parsed.host}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${key}`,
        "Sec-WebSocket-Version: 13",
        ...(options.protocols.length > 0
          ? [`Sec-WebSocket-Protocol: ${options.protocols.join(", ")}`]
          : []),
        ...extraHeaders,
        "",
        "",
      ];
      try {
        await net.write({
          id,
          data: new TextEncoder().encode(requestLines.join(LINE_END)),
          end: false,
        });
      } catch {
        if (!this.#aborted) this.#fail();

        return;
      }
      await this.#readLoop(id, expectedAccept, {
        cursor: openCursor,
        buffer: Buffer.alloc(0),
        upgraded: false,
        delay: FIRST_POLL_MS,
      });
    }

    async #readLoop(
      id: string,
      expectedAccept: string,
      progress: Readonly<ReadProgress>,
    ): Promise<void> {
      if (this.#isStopped()) return;
      const read = await net.read({ id, cursor: progress.cursor }).catch(() => undefined);
      if (this.#isStopped()) return;
      if (read === undefined) {
        this.#fail();

        return;
      }
      let nextBuffer = progress.buffer;
      let nextUpgraded = progress.upgraded;
      if (read.data.length > 0) {
        nextBuffer = Buffer.concat([progress.buffer, Buffer.from(read.data)]);
        if (!nextUpgraded) {
          const accepted = this.#tryCompleteUpgrade(nextBuffer, expectedAccept);
          if (accepted === "invalid") {
            this.#fail();

            return;
          }
          if (accepted !== undefined) {
            nextBuffer = accepted;
            nextUpgraded = true;
          }
        }
        if (nextUpgraded) {
          nextBuffer = this.#drainFrames(nextBuffer);
          if (this.#isStopped()) return;
        }
      }
      if (read.error !== null) {
        this.#fail();

        return;
      }
      if (read.end || read.state === "closed") {
        if (!nextUpgraded) this.#fail();
        else if (!this.#echoingClose) this.#finishClose(CLOSE_ABNORMAL, "", false);

        return;
      }
      const nextDelay =
        read.data.length > 0
          ? FIRST_POLL_MS
          : Math.min(progress.delay * BACKOFF_FACTOR, LONGEST_POLL_MS);
      await pause(nextDelay);
      await this.#readLoop(id, expectedAccept, {
        cursor: read.cursor,
        buffer: nextBuffer,
        upgraded: nextUpgraded,
        delay: nextDelay,
      });
    }

    #tryCompleteUpgrade(buffer: Buffer, expectedAccept: string): Buffer | "invalid" | undefined {
      const headEnd = buffer.indexOf(HEAD_END);
      if (headEnd === -1) return undefined;
      const headText = buffer.subarray(0, headEnd).toString("latin1");
      const protocol = verifyUpgradeHead(headText, expectedAccept);
      if (protocol === undefined) return "invalid";
      this.#protocol = protocol;
      this.#readyState = READY_OPEN;
      this.dispatchEvent(new Event("open"));

      return buffer.subarray(headEnd + HEAD_END.length);
    }

    #drainFrames(initial: Buffer): Buffer {
      let buffer = initial;
      while (this.#readyState !== READY_CLOSED) {
        const frame = decodeFrame(buffer);
        if (frame === undefined) break;
        buffer = frame.rest;
        this.#handleFrame(frame);
      }

      return buffer;
    }

    #handleFrame(frame: Readonly<DecodedFrame>): void {
      if (frame.opcode >= CONTROL_OPCODE_MIN) {
        this.#handleControlFrame(frame);

        return;
      }
      if (frame.opcode === OPCODE_TEXT || frame.opcode === OPCODE_BINARY) {
        if (frame.fin) {
          this.#emitMessage(frame.opcode, frame.payload);
        } else {
          this.#fragmentOpcode = frame.opcode;
          this.#fragments = [frame.payload];
        }

        return;
      }
      if (frame.opcode === OPCODE_CONTINUATION && this.#fragmentOpcode !== undefined) {
        this.#fragments.push(frame.payload);
        if (frame.fin) {
          const opcode = this.#fragmentOpcode;
          const combined = Uint8Array.from(Buffer.concat(this.#fragments));
          this.#fragmentOpcode = undefined;
          this.#fragments = [];
          this.#emitMessage(opcode, combined);
        }
      }
    }

    #handleControlFrame(frame: Readonly<DecodedFrame>): void {
      if (frame.opcode === OPCODE_PING) {
        this.#queueWrite(encodeClientFrame(OPCODE_PONG, frame.payload));

        return;
      }
      if (frame.opcode === OPCODE_CLOSE) {
        const view =
          frame.payload.length >= CLOSE_CODE_BYTES
            ? new DataView(frame.payload.buffer, frame.payload.byteOffset, frame.payload.byteLength)
            : undefined;
        const code = view === undefined ? CLOSE_NO_STATUS : view.getUint16(0, false);
        const reason =
          frame.payload.length > CLOSE_CODE_BYTES
            ? new TextDecoder().decode(frame.payload.subarray(CLOSE_CODE_BYTES))
            : "";
        if (!this.#sentClose) {
          this.#sentClose = true;
          this.#echoingClose = true;
          this.#readyState = READY_CLOSING;
          this.#queueWrite(
            encodeClientFrame(OPCODE_CLOSE, frame.payload),
            () => {
              this.#finishClose(code, reason, true);
            },
            true,
          );

          return;
        }
        this.#finishClose(code, reason, true);
      }
    }

    #emitMessage(opcode: number, payload: Uint8Array): void {
      const data: unknown =
        opcode === OPCODE_TEXT
          ? new TextDecoder().decode(payload)
          : this.binaryType === "arraybuffer"
            ? payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength)
            : new Blob([Uint8Array.from(payload)]);
      this.dispatchEvent(new MessageEvent("message", { data, origin: this.#origin }));
    }
  }

  return MachineWebSocket;
}
