/**
 * Network and system built-ins that have no browser equivalent: `http`, `https`, `net`, `tls`, `zlib`, `dns`, `http2` and `v8`. Reading constants and defining classes works. Servers and the connections to them are the process's loopback (`loopback.ts`, `http-server.ts`): a connection reaches a server the process listens with, and fails as a refused connection would anywhere else. An http or https request (`http-client.ts`) goes over that loopback to a server the process listens with, and through `fetch` to anything else; the other operations that need a socket throw a clear error, because all outbound traffic in the browser goes through `fetch`.
 */
import { Buffer } from "buffer";
import EventEmitter from "./events.ts";
import {
  HttpServer,
  IncomingMessage,
  type RequestListener,
  ServerResponse,
} from "./http-server.ts";
import {
  type ConnectionListener,
  type ConnectTarget,
  listenerFor,
  LoopbackServer,
  LoopbackSocket,
} from "./loopback.ts";
import { ClientRequest, STATUS_CODES, getFor, requestFor } from "./http-client.ts";
import { tlsOptionsOf } from "./machine-fetch.ts";
import { type MachineSocket, openMachineSocket } from "./machine-socket.ts";
import { currentProvider, hostInfo } from "./provider.ts";

const DEFAULT_ADDRESS = "127.0.0.1";
const IPV4_BITS = 32;
const IPV4_BASE = 256;
const MAX_HEADER_SIZE = 16_384;
const FAKE_TOTAL_HEAP = 5e7;
const FAKE_USED_HEAP = 3e7;
const FAKE_HEAP_LIMIT = 4e9;
const FAKE_AVAILABLE_HEAP = 3e9;
const Z_SYNC_FLUSH = 2;
const Z_FINISH = 4;
const BROTLI_PARAM_QUALITY = 1;
const IP_V4 = 4;
const IP_V6 = 6;

const unavailable =
  (name: string): ((...args: readonly never[]) => never) =>
  () => {
    throw new Error(`${name} is not available in the browser shim (use fetch)`);
  };

/** Reads `connect`'s overloaded arguments: an options object, a socket path, or a port and optional host. */
function connectTarget(args: readonly unknown[]): ConnectTarget {
  const [first, second] = args;
  if (typeof first === "object" && first !== null) {
    const path: unknown = Reflect.get(first, "path");
    const host: unknown = Reflect.get(first, "host");
    const port: unknown = Reflect.get(first, "port");

    return {
      path: typeof path === "string" ? path : undefined,
      host: typeof host === "string" ? host : undefined,
      port: port === undefined ? undefined : Number(port),
    };
  }
  if (typeof first === "string" && !/^\d+$/u.test(first)) {
    return { path: first, host: undefined, port: undefined };
  }

  return {
    path: undefined,
    host: typeof second === "string" ? second : undefined,
    port: first === undefined ? undefined : Number(first),
  };
}

/** The callback among `connect`'s arguments, run once the connection is made. */
function connectCallback(args: readonly unknown[]): (() => void) | undefined {
  return args.find((argument): argument is () => void => typeof argument === "function");
}

/** `net.Socket`: a socket in the process's loopback (see `loopback.ts`), which `connect` links to the server listening at its target, or fails as a refused connection would when none does. */
class Socket extends LoopbackSocket {
  connect(...args: readonly unknown[]): this {
    return this.connectTo(connectTarget(args), connectCallback(args));
  }
}

/** Converts a parsed `connect` target to the provider contract's `NetTarget`. */
function toNetTarget(target: Readonly<ConnectTarget>) {
  return target.path !== undefined
    ? ({ kind: "unix", path: target.path } as const)
    : ({
        kind: "tcp",
        host: target.host === undefined || target.host === "" ? DEFAULT_ADDRESS : target.host,
        port: target.port ?? 0,
      } as const);
}

/** Connects over the process's in-realm loopback when a server listens there, else over the provider's `net` capability when the host has network access, else fails as a refused loopback connection. */
function connectSocket(...args: readonly unknown[]): Socket | MachineSocket {
  const target = connectTarget(args);
  const done = connectCallback(args);
  if (listenerFor(target) === undefined && hostInfo().network) {
    return openMachineSocket(currentProvider().async.net, toNetTarget(target), undefined, done);
  }

  return new Socket().connectTo(target, done);
}

/** Opens a TLS connection through the provider's `net` capability when the host has network access, else throws as an unavailable browser built-in. */
function connectTls(...args: readonly unknown[]): MachineSocket {
  if (!hostInfo().network) {
    throw new Error("tls.connect is not available in the browser shim (use fetch)");
  }
  const target = connectTarget(args);
  const done = connectCallback(args);
  const optionsObject = args.find(
    (argument): argument is object => typeof argument === "object" && argument !== null,
  );
  const tlsOptions = tlsOptionsOf(optionsObject) ?? {};

  return openMachineSocket(currentProvider().async.net, toNetTarget(target), tlsOptions, done);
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
 * Node's `http.Agent`, with the methods a caller that wraps or extends an agent reads (Claude Code binds `createConnection` of the agent it builds). The shims' `http.request` never asks an agent for a connection, since a request is a fetch or, to a server the process listens with, a loopback connection of its own; `createConnection` called directly connects as `net.createConnection` does.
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

  createConnection(...args: readonly unknown[]): Socket | MachineSocket {
    return connectSocket(...args);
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
    // No request the shims make reuses an agent's socket.
  }

  destroy(): void {
    // The agent holds no socket of its own.
  }
}

/** The surface `http` and `https` share. Each call builds its own agent, as the two modules are separate objects. A request is sent with `fetch`, or over the loopback to a server the process listens with, its protocol the module's unless its arguments name one. `IncomingMessage` is the server's request class, as a server's listeners receive it. */
function httpLike(protocol: "http:" | "https:"): {
  STATUS_CODES: Readonly<Record<number, string>>;
  METHODS: string[];
  Agent: typeof Agent;
  globalAgent: Agent;
  request: (...args: readonly unknown[]) => ClientRequest;
  get: (...args: readonly unknown[]) => ClientRequest;
  createServer: (
    options?: Readonly<Record<string, unknown>> | RequestListener,
    onRequest?: RequestListener,
  ) => HttpServer;
  maxHeaderSize: number;
  constants: Record<string, never>;
  Http2ServerRequest: typeof EventEmitter;
  validateHeaderName: () => void;
  validateHeaderValue: () => void;
  ClientRequest: typeof ClientRequest;
  IncomingMessage: typeof IncomingMessage;
  ServerResponse: typeof ServerResponse;
  Server: typeof HttpServer;
} {
  return {
    STATUS_CODES,
    METHODS: ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"],
    Agent,
    globalAgent: new Agent(),
    request: requestFor(protocol),
    get: getFor(protocol),
    createServer: (
      options?: Readonly<Record<string, unknown>> | RequestListener,
      onRequest?: RequestListener,
    ) => new HttpServer(options, onRequest),
    maxHeaderSize: MAX_HEADER_SIZE,
    constants: {},
    Http2ServerRequest: class extends EventEmitter {},
    validateHeaderName: () => undefined,
    validateHeaderValue: () => undefined,
    ClientRequest,
    IncomingMessage,
    ServerResponse,
    Server: HttpServer,
  };
}

export const http = httpLike("http:");
export const https = httpLike("https:");

export const net = {
  BlockList,
  SocketAddress,
  Socket,
  Server: LoopbackServer,
  connect: (...args: readonly unknown[]): Socket | MachineSocket => connectSocket(...args),
  createConnection: (...args: readonly unknown[]): Socket | MachineSocket => connectSocket(...args),
  createServer: (
    options?: Readonly<Record<string, unknown>> | ConnectionListener,
    onConnection?: ConnectionListener,
  ): LoopbackServer => new LoopbackServer(options, onConnection),
  isIP: (value: string): 0 | typeof IP_V4 | typeof IP_V6 =>
    IPV4_PATTERN.test(value) ? IP_V4 : value.includes(":") ? IP_V6 : 0,
  isIPv4: (value: string): boolean => IPV4_PATTERN.test(value),
  isIPv6: (value: string): boolean => value.includes(":"),
  getDefaultAutoSelectFamily: (): boolean => false,
  setDefaultAutoSelectFamily: (): void => undefined,
  setDefaultAutoSelectFamilyAttemptTimeout: (): void => undefined,
};

/** The trust list of a machine that makes no connections of its own. The CLI refuses to start a client with an empty one; TLS is then the browser's, so one placeholder entry stands in. */
const PLACEHOLDER_ROOTS: readonly string[] = [
  "-----BEGIN CERTIFICATE-----\nc2hpbS1icm93c2VyLXRydXN0LXBsYWNlaG9sZGVy\n-----END CERTIFICATE-----\n",
];

/** The certificate authorities of one of Node's sets (`tls.getCACertificates`): the machine's, when it makes connections of its own and its TLS is the one a request uses; else the placeholder for the sets a connection trusts by default, and none for the others. */
function caCertificates(store: "default" | "system" | "bundled" | "extra"): string[] {
  if (hostInfo().network) return currentProvider().sync.net.certificates({ store });

  return store === "default" || store === "bundled" ? [...PLACEHOLDER_ROOTS] : [];
}

export const tls = {
  connect: (...args: readonly unknown[]): MachineSocket => connectTls(...args),
  createServer: unavailable("tls.createServer"),
  /** The set the runtime ships, read when asked, since the machine is chosen after the shims load. */
  get rootCertificates(): readonly string[] {
    return caCertificates("bundled");
  },
  getCACertificates: (store: "default" | "system" | "bundled" | "extra" = "default"): string[] =>
    caCertificates(store),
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
