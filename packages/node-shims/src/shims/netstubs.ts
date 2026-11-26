/**
 * Network and system built-ins that have no browser equivalent: `http`, `https`, `net`, `tls`, `zlib`, `dns`, `http2` and `v8`. Reading constants and defining classes works; an http or https request is sent with `fetch` (`http-client.ts`); opening sockets or servers fails in the way a refused connection would, or throws a clear error, because all outbound traffic in the browser goes through `fetch`.
 */
import { Buffer } from "buffer";
import EventEmitter from "./events.ts";
import { ClientRequest, IncomingMessage, STATUS_CODES, getFor, requestFor } from "./http-client.ts";

/** A callback of a listening server that may be omitted. */
type Done = (...args: readonly unknown[]) => unknown;

const DEFAULT_ADDRESS = "127.0.0.1";
const IPV4_BITS = 32;
const IPV4_BASE = 256;
const MAX_HEADER_SIZE = 16_384;
const FAKE_TOTAL_HEAP = 5e7;
const FAKE_USED_HEAP = 3e7;
const FAKE_HEAP_LIMIT = 4e9;
const FAKE_AVAILABLE_HEAP = 3e9;
const ERRNO_NOENT = -2;
const ERRNO_CONNREFUSED = -111;
const Z_SYNC_FLUSH = 2;
const Z_FINISH = 4;
const BROTLI_PARAM_QUALITY = 1;
const IP_V4 = 4;
const IP_V6 = 6;

/** A server that never accepts connections: `listen` reports success on the next task, so code that starts a local server can carry on. */
class FakeServer extends EventEmitter {
  _addr: string | { address: string; family: string; port: number } | null = null;

  listening = false;

  /** Records the port (or path) asked for and emits "listening" on the next task, then calls the callback if one was given. */
  listen(...args: readonly unknown[]): this {
    const done = args.find((argument): argument is Done => typeof argument === "function");
    const [first] = args;
    this._addr =
      typeof first === "string"
        ? first
        : { address: DEFAULT_ADDRESS, family: "IPv4", port: typeof first === "number" ? first : 0 };
    setTimeout(() => {
      this.listening = true;
      this.emit("listening");
      done?.();
    }, 0);

    return this;
  }

  close(done?: Done): this {
    this.listening = false;
    setTimeout(() => {
      this.emit("close");
      done?.();
    }, 0);

    return this;
  }

  address(): string | { address: string; family: string; port: number } | null {
    return this._addr;
  }

  unref(): this {
    return this;
  }

  ref(): this {
    return this;
  }

  getConnections(done?: (error: Error | null, count: number) => void): this {
    done?.(null, 0);

    return this;
  }

  override setMaxListeners(): this {
    return this;
  }
}

const unavailable =
  (name: string): ((...args: readonly never[]) => never) =>
  () => {
    throw new Error(`${name} is not available in the browser shim (use fetch)`);
  };

/** A value as it appears in an error message: its string form, or JSON for an object. */
function plain(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "object") return JSON.stringify(value);

  return typeof value === "number" || typeof value === "boolean" || value === undefined
    ? String(value)
    : typeof value;
}

/** The error of a connection attempt that nothing answers: ENOENT for a socket path, ECONNREFUSED for a port. */
class ConnectError extends Error {
  errno: number;

  code: string;

  syscall = "connect";

  address: string;

  declare port?: number;

  constructor(target: ConnectTarget) {
    const { path, host, port } = target;
    const address = typeof host === "string" && host !== "" ? host : DEFAULT_ADDRESS;
    super(
      path === undefined
        ? `connect ECONNREFUSED ${address}:${plain(port)}`
        : `connect ENOENT ${plain(path)}`,
    );
    if (path === undefined) {
      this.errno = ERRNO_CONNREFUSED;
      this.code = "ECONNREFUSED";
      this.address = address;
      this.port = Number(port);
    } else {
      this.errno = ERRNO_NOENT;
      this.code = "ENOENT";
      this.address = plain(path);
    }
  }
}

/** Where a connection was asked to go: a socket path, or a host and port. */
interface ConnectTarget {
  path: unknown;
  host: unknown;
  port: unknown;
}

/** Reads `connect`'s overloaded arguments: an options object, a socket path, or a port and optional host. */
function connectTarget(args: readonly unknown[]): ConnectTarget {
  const [first, second] = args;
  if (typeof first === "object" && first !== null) {
    return {
      path: Reflect.get(first, "path"),
      host: Reflect.get(first, "host"),
      port: Reflect.get(first, "port"),
    };
  }
  if (typeof first === "string") return { path: first, host: undefined, port: undefined };

  return { path: undefined, host: typeof second === "string" ? second : undefined, port: first };
}

/** Fails a connection attempt as an unanswered one: "error" then "close" (with the had-error flag) on the next task. */
function refuse<S extends EventEmitter>(socket: S, args: readonly unknown[]): S {
  const failure = new ConnectError(connectTarget(args));
  setTimeout(() => {
    socket.emit("error", failure);
    socket.emit("close", true);
  }, 0);

  return socket;
}

class Socket extends EventEmitter {
  connect(...args: readonly unknown[]): this {
    const done = args.find((argument): argument is Done => typeof argument === "function");
    if (done) this.once("connect", done);

    return refuse(this, args);
  }

  destroy(): void {
    // Nothing is open.
  }

  setTimeout(): this {
    return this;
  }

  setNoDelay(): this {
    return this;
  }

  setKeepAlive(): this {
    return this;
  }

  unref(): this {
    return this;
  }

  ref(): this {
    return this;
  }
}

type BlockRule =
  | ["address", string, string]
  | ["range", string, string, string]
  | ["subnet", string, number, string];

const IPV4_PATTERN = /^\d{1,3}(\.\d{1,3}){3}$/;

const ipv4ToNumber = (address: string): number =>
  address.split(".").reduce((total, part) => total * IPV4_BASE + Number(part), 0);

class BlockList {
  rules: BlockRule[] = [];

  addAddress(address: string, family = "ipv4"): void {
    this.rules.push(["address", address, family]);
  }

  addRange(start: string, end: string, family = "ipv4"): void {
    this.rules.push(["range", start, end, family]);
  }

  addSubnet(network: string, prefix: number, family = "ipv4"): void {
    this.rules.push(["subnet", network, prefix, family]);
  }

  /** Whether an address is listed, as an address, in a range or in a subnet. Ranges and subnets apply to IPv4 only. */
  check(address: string, family = "ipv4"): boolean {
    for (const rule of this.rules) {
      if (rule[0] === "address" && rule[1] === address) return true;
      if (family !== "ipv4" || !IPV4_PATTERN.test(address)) continue;
      if (
        rule[0] === "range" &&
        ipv4ToNumber(address) >= ipv4ToNumber(rule[1]) &&
        ipv4ToNumber(address) <= ipv4ToNumber(rule[2])
      ) {
        return true;
      }
      if (rule[0] === "subnet") {
        const bits = IPV4_BITS - rule[2];
        if (bits >= 0 && ipv4ToNumber(address) >>> bits === ipv4ToNumber(rule[1]) >>> bits)
          return true;
      }
    }

    return false;
  }
}

class SocketAddress {
  address: string;

  port: number;

  family: string;

  flowlabel: number;

  constructor(
    options: Readonly<{
      address?: string;
      port?: number;
      family?: string;
      flowlabel?: number;
    }> = {},
  ) {
    this.address = options.address ?? DEFAULT_ADDRESS;
    this.port = options.port ?? 0;
    this.family = options.family ?? "ipv4";
    this.flowlabel = options.flowlabel ?? 0;
  }
}

/**
 * Node's `http.Agent`, with the methods a caller that wraps or extends an agent reads (Claude Code binds `createConnection` of the agent it builds). The shims' `http.request` never asks an agent for a connection, since a request is a fetch; `createConnection` called directly fails as `net.createConnection` does.
 */
class Agent extends EventEmitter {
  options: unknown;

  sockets: Record<string, unknown[]> = {};

  freeSockets: Record<string, unknown[]> = {};

  requests: Record<string, unknown[]> = {};

  constructor(options?: unknown) {
    super();
    this.options = options;
  }

  createConnection(...args: readonly unknown[]): Socket {
    return refuse(new Socket(), args);
  }

  /** The key Node files a connection under: host, port and local address, joined with colons. */
  getName(options?: Readonly<{ host?: string; port?: number; localAddress?: string }>): string {
    return `${options?.host ?? "localhost"}:${options?.port === undefined ? "" : String(options.port)}:${options?.localAddress ?? ""}`;
  }

  addRequest(): void {
    // No request the shims make is queued on an agent.
  }

  keepSocketAlive(): boolean {
    return true;
  }

  reuseSocket(): void {
    // No socket is ever opened to reuse.
  }

  destroy(): void {
    // A request is a fetch: no socket is ever opened.
  }
}

/** The surface `http` and `https` share. Each call builds its own agent, as the two modules are separate objects; a request is sent with `fetch`, its protocol the module's unless its arguments name one. */
function httpLike(protocol: "http:" | "https:"): {
  STATUS_CODES: Readonly<Record<number, string>>;
  METHODS: string[];
  Agent: typeof Agent;
  globalAgent: Agent;
  request: (...args: readonly unknown[]) => ClientRequest;
  get: (...args: readonly unknown[]) => ClientRequest;
  createServer: () => FakeServer;
  maxHeaderSize: number;
  constants: Record<string, never>;
  Http2ServerRequest: typeof EventEmitter;
  validateHeaderName: () => void;
  validateHeaderValue: () => void;
  ClientRequest: typeof ClientRequest;
  IncomingMessage: typeof IncomingMessage;
  ServerResponse: typeof EventEmitter;
  Server: typeof FakeServer;
} {
  return {
    STATUS_CODES,
    METHODS: ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"],
    Agent,
    globalAgent: new Agent(),
    request: requestFor(protocol),
    get: getFor(protocol),
    createServer: () => new FakeServer(),
    maxHeaderSize: MAX_HEADER_SIZE,
    constants: {},
    Http2ServerRequest: class extends EventEmitter {},
    validateHeaderName: () => undefined,
    validateHeaderValue: () => undefined,
    ClientRequest,
    IncomingMessage,
    ServerResponse: class extends EventEmitter {},
    Server: FakeServer,
  };
}

export const http = httpLike("http:");
export const https = httpLike("https:");

export const net = {
  BlockList,
  SocketAddress,
  Socket,
  Server: FakeServer,
  connect: (...args: readonly unknown[]): Socket => refuse(new Socket(), args),
  createConnection: (...args: readonly unknown[]): Socket => refuse(new Socket(), args),
  createServer: (): FakeServer => new FakeServer(),
  isIP: (value: string): 0 | typeof IP_V4 | typeof IP_V6 =>
    IPV4_PATTERN.test(value) ? IP_V4 : value.includes(":") ? IP_V6 : 0,
  isIPv4: (value: string): boolean => IPV4_PATTERN.test(value),
  isIPv6: (value: string): boolean => value.includes(":"),
  getDefaultAutoSelectFamily: (): boolean => false,
  setDefaultAutoSelectFamily: (): void => undefined,
  setDefaultAutoSelectFamilyAttemptTimeout: (): void => undefined,
};

export const tls = {
  connect: unavailable("tls.connect"),
  createServer: unavailable("tls.createServer"),
  // The CLI refuses to start a client with an empty trust list; in the browser TLS is the browser's, so one placeholder entry stands in.
  rootCertificates: [
    "-----BEGIN CERTIFICATE-----\nc2hpbS1icm93c2VyLXRydXN0LXBsYWNlaG9sZGVy\n-----END CERTIFICATE-----\n",
  ],
  DEFAULT_MIN_VERSION: "TLSv1.2",
  DEFAULT_MAX_VERSION: "TLSv1.3",
  TLSSocket: Socket,
  checkServerIdentity: (): undefined => undefined,
  createSecureContext: (): Record<string, never> => ({}),
  getCiphers: (): string[] => [],
};

/** Runs the browser's compression stream over `input`. The write and the read run together: awaiting the write first would stall on backpressure for a large input. */
async function squeeze(
  format: CompressionFormat,
  decompress: boolean,
  input: Uint8Array | ArrayBuffer,
): Promise<Buffer> {
  const stream = decompress ? new DecompressionStream(format) : new CompressionStream(format);
  const writer = stream.writable.getWriter();
  const chunk = input instanceof Uint8Array ? Uint8Array.from(input) : new Uint8Array(input);
  const [, bytes] = await Promise.all([
    Promise.all([writer.write(chunk), writer.close()]),
    new Response(stream.readable).arrayBuffer(),
  ]);

  return Buffer.from(bytes);
}

type ZlibCallback = (error: Error | null, result?: Buffer) => void;

function isZlibCallback(value: unknown): value is ZlibCallback {
  return typeof value === "function";
}

/** The callback form of an asynchronous compression: `(buffer, [options], callback)`. A missing callback throws a TypeError, as in Node. */
function callbackCompression(format: CompressionFormat, decompress: boolean) {
  function run(input: Uint8Array | ArrayBuffer, done: ZlibCallback): void;
  function run(input: Uint8Array | ArrayBuffer, options: unknown, done: ZlibCallback): void;
  function run(input: Uint8Array | ArrayBuffer, second: unknown, third?: unknown): void {
    const done = isZlibCallback(second) ? second : third;
    if (!isZlibCallback(done))
      throw new TypeError('The "callback" argument must be of type function');
    squeeze(format, decompress, input).then(
      (result) => {
        done(null, result);
      },
      (error: unknown) => {
        done(error instanceof Error ? error : new Error(String(error)));
      },
    );
  }

  return run;
}

/** Brotli cannot be done on the browser's compression streams: the callback gets an error at once. */
function brotliUnavailable(input: Uint8Array | ArrayBuffer, done: ZlibCallback): void;
function brotliUnavailable(
  input: Uint8Array | ArrayBuffer,
  options: unknown,
  done: ZlibCallback,
): void;
function brotliUnavailable(
  input: Uint8Array | ArrayBuffer,
  second: unknown,
  third?: unknown,
): void {
  const done = isZlibCallback(second) ? second : third;
  if (!isZlibCallback(done))
    throw new TypeError('The "callback" argument must be of type function');
  done(new Error("brotli is not available in the browser shim"));
}

/** The reversed polynomial of the CRC-32 that gzip, ZIP and AWS event streams use. */
const CRC32_POLYNOMIAL = 0xedb88320;
const BYTE_VALUES = 256;
const BITS_PER_BYTE = 8;
const BYTE_MASK = 0xff;
const CRC32_TABLE = Uint32Array.from({ length: BYTE_VALUES }, (_, byte) => {
  let remainder = byte;
  for (let bit = 0; bit < BITS_PER_BYTE; bit += 1) {
    remainder = (remainder & 1) === 1 ? (remainder >>> 1) ^ CRC32_POLYNOMIAL : remainder >>> 1;
  }

  return remainder;
});

/** Node's `zlib.crc32`: the CRC-32 of the data (a string is read as UTF-8), continuing from `value`, the checksum of the bytes before it. */
function crc32(data: string | NodeJS.ArrayBufferView, value = 0): number {
  const bytes =
    typeof data === "string"
      ? new TextEncoder().encode(data)
      : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  let remainder = ~value;
  for (const byte of bytes) {
    remainder = (remainder >>> BITS_PER_BYTE) ^ (CRC32_TABLE[(remainder ^ byte) & BYTE_MASK] ?? 0);
  }

  return ~remainder >>> 0;
}

/**
 * Asynchronous compression runs on the browser's CompressionStream; the synchronous forms cannot, and throw. The checksum is computed here.
 */
export const zlib = {
  crc32,
  gzip: callbackCompression("gzip", false),
  gunzip: callbackCompression("gzip", true),
  unzip: callbackCompression("gzip", true),
  deflate: callbackCompression("deflate", false),
  inflate: callbackCompression("deflate", true),
  deflateRaw: callbackCompression("deflate-raw", false),
  inflateRaw: callbackCompression("deflate-raw", true),
  brotliCompress: brotliUnavailable,
  brotliDecompress: brotliUnavailable,
  deflateSync: unavailable("zlib.deflateSync"),
  deflateRawSync: unavailable("zlib.deflateRawSync"),
  inflateRawSync: unavailable("zlib.inflateRawSync"),
  createZstdDecompress: unavailable("zlib.createZstdDecompress"),
  createZstdCompress: unavailable("zlib.createZstdCompress"),
  constants: { Z_SYNC_FLUSH, Z_FINISH, BROTLI_PARAM_QUALITY },
  gzipSync: unavailable("zlib.gzipSync"),
  gunzipSync: unavailable("zlib.gunzipSync"),
  inflateSync: unavailable("zlib.inflateSync"),
  brotliCompressSync: unavailable("zlib.brotliCompressSync"),
  brotliDecompressSync: unavailable("zlib.brotliDecompressSync"),
  createGzip: unavailable("zlib.createGzip"),
  createGunzip: unavailable("zlib.createGunzip"),
  createBrotliDecompress: unavailable("zlib.createBrotliDecompress"),
  createInflate: unavailable("zlib.createInflate"),
};

/** The error of a lookup: every host is not found, because the browser resolves names itself. */
class LookupError extends Error {
  code = "ENOTFOUND";

  constructor(host: string) {
    super(`dns.lookup is not available in the browser shim: ${host}`);
  }
}

export const dns = {
  lookup: (host: string, second: unknown, third?: unknown): void => {
    const done = typeof second === "function" ? second : third;
    if (typeof done !== "function")
      throw new TypeError('The "callback" argument must be of type function');
    Reflect.apply(done, undefined, [new LookupError(host)]);
  },
  promises: {
    lookup: async (host: string): Promise<never> => Promise.reject(new LookupError(host)),
  },
  setDefaultResultOrder: (): void => undefined,
  getDefaultResultOrder: (): string => "verbatim",
};

export const http2 = {
  constants: {},
  connect: unavailable("http2.connect"),
  createServer: unavailable("http2.createServer"),
};

/** The heap figures `v8.getHeapStatistics` reports: fixed, since the browser does not expose them. */
interface HeapStatistics {
  total_heap_size: number;
  used_heap_size: number;
  heap_size_limit: number;
  total_available_size: number;
}

export const v8 = {
  getHeapStatistics: (): HeapStatistics => ({
    total_heap_size: FAKE_TOTAL_HEAP,
    used_heap_size: FAKE_USED_HEAP,
    heap_size_limit: FAKE_HEAP_LIMIT,
    total_available_size: FAKE_AVAILABLE_HEAP,
  }),
  getHeapSpaceStatistics: (): never[] => [],
  setFlagsFromString: (): void => undefined,
  serialize: (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value)),
  deserialize: (bytes: Uint8Array): unknown => JSON.parse(new TextDecoder().decode(bytes)),
};

/** The stubs by module name, which the registry's `__NODE_STUB` serves. */
export const registry = { http, https, net, tls, zlib, dns, http2, v8 };
