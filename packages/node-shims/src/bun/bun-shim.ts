/**
 * The subset of Bun's global that Claude Code calls, as plain TypeScript over Node's built-in modules (which the browser bundle resolves to the shims) and small npm packages. Installing it defines `globalThis.Bun`; any member that is not implemented is a function that throws an error naming it, so a call to a missing member fails loudly.
 */
import { Buffer } from "buffer";
import { spawn as nodeSpawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import { decompress as zstdDecompressBytes } from "fzstd";
import { gunzipSync, gzipSync } from "fflate";
import semver from "semver";
import sliceAnsi from "slice-ansi";
import stringWidth from "string-width";
import { BUN_VERSION } from "./bun-version.ts";
import type { CellSegmenter } from "./cell-segmenter.ts";
import stripAnsi from "strip-ansi";
import wrapAnsi from "wrap-ansi";
import YAML from "yaml";

const DEFAULT_YAML_INDENT = 2;

/** Options of `Bun.which`. */
export interface WhichOptions {
  /** The search path; defaults to the process's `PATH`. */
  readonly PATH?: string;
}

/** How one of a spawned process's standard streams is connected. */
export type StdioMode = "inherit" | "pipe" | undefined;

/** Options of `Bun.spawn`. */
export interface SpawnOptions {
  readonly cmd?: readonly string[];
  readonly cwd?: string;
  readonly env?: Record<string, string | undefined>;
  /** The name the program is started under, its `argv[0]`. */
  readonly argv0?: string;
  readonly stdin?: StdioMode;
  readonly stdout?: StdioMode;
  readonly stderr?: StdioMode;
  /** Kills the process with `killSignal` once it has run this long, in milliseconds. */
  readonly timeout?: number;
  /** The signal a timeout or an abort sends. Default SIGTERM. */
  readonly killSignal?: NodeJS.Signals | number;
  /** Kills the process with `killSignal` when it aborts. */
  readonly signal?: AbortSignal;
}

/** A standard stream of a process `Bun.spawn` started: a web stream with Bun's way of reading it whole. */
export type SubprocessOutput = ReadableStream<Uint8Array> & { text: () => Promise<string> };

/** A process started by `Bun.spawn`. */
export interface Subprocess {
  readonly pid: number | undefined;
  /** Resolves with the exit code once the process has closed. */
  readonly exited: Promise<number>;
  /** The exit code, or null while the process runs. */
  readonly exitCode: number | null;
  /** The signal that ended the process, or null while it runs or when it exited by itself. */
  readonly signalCode: string | null;
  kill: (signal?: NodeJS.Signals | number) => boolean;
  readonly stdout: SubprocessOutput | null;
  readonly stderr: SubprocessOutput | null;
  readonly stdin: { write: (data: string | Uint8Array) => boolean; end: () => void } | null;
}

/** The result of `Bun.file`. */
export interface BunFile {
  readonly name: string;
  text: () => Promise<string>;
  arrayBuffer: () => Promise<ArrayBuffer>;
  exists: () => Promise<boolean>;
}

/** The data Bun's compression functions take: text, as UTF-8, or bytes. */
type BunBytes = string | ArrayBuffer | NodeJS.ArrayBufferView;

/** `data` as the bytes Bun's compression functions read. */
function bytesOf(data: BunBytes): Uint8Array {
  if (typeof data === "string") return new TextEncoder().encode(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);

  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

/** Status values reported by `Bun.peek.status`. */
export type BunPeekStatus = "fulfilled" | "pending" | "rejected";

/** Synchronous inspection shim matching the subset of `Bun.peek` called by Claude Code. */
export type BunPeek = (<T>(value: T) => T) & {
  readonly status: (value: unknown) => BunPeekStatus;
};

/** The implemented members of the global. */
export interface BunApi {
  readonly version: string;
  stringWidth: (text: string, options?: Parameters<typeof stringWidth>[1]) => number;
  stripANSI: (text: string) => string;
  sliceAnsi: (text: string, start: number | undefined, end?: number) => string;
  wrapAnsi: (text: string, columns: number, options?: Parameters<typeof wrapAnsi>[2]) => string;
  readonly semver: {
    satisfies: (version: string, range: string) => boolean;
    order: (a: string, b: string) => number;
  };
  hash: (data: string | Uint8Array, seed?: number) => bigint;
  which: (command: string, options?: WhichOptions) => string | null;
  deepEquals: (a: unknown, b: unknown) => boolean;
  sleepSync: (milliseconds: number) => void;
  gzipSync: (data: BunBytes) => Uint8Array;
  gunzipSync: (data: BunBytes) => Uint8Array;
  zstdDecompressSync: (data: BunBytes) => Buffer;
  zstdDecompress: (data: BunBytes) => Promise<Buffer>;
  gc: () => void;
  spawn: (command: readonly string[] | SpawnOptions, options?: SpawnOptions) => Subprocess;
  file: (filePath: string) => BunFile;
  readonly unsafe: Record<string, never>;
  /** Optional host-specific `ant` helpers (such as `CellSegmenter`) injected through `BunInit`. */
  readonly ant?: { readonly CellSegmenter?: typeof CellSegmenter };
  readonly YAML: {
    parse: (text: string) => unknown;
    stringify: (value: unknown, replacer: unknown, indent?: number) => string;
  };
  readonly stdin: { stream: () => ReadableStream<Uint8Array>; text: () => Promise<string> };
  readonly FetchSession: typeof FetchSession;
  readonly isStandaloneExecutable: boolean;
  readonly main: string | undefined;
  readonly peek: BunPeek;
}

/** Optional runtime configuration read from `globalThis.__BUN_INIT` when installing `globalThis.Bun`. */
export interface BunInit {
  /** Whether `Bun.isStandaloneExecutable` reports `true`. Defaults to `false`. */
  readonly isStandaloneExecutable?: boolean;
  /** Optional `Bun.ant` hooks injected by the host runtime. */
  readonly ant?: { readonly CellSegmenter?: typeof CellSegmenter };
}

declare global {
  /** Set by a runtime host before loading a bundle to opt into standalone or host-specific Bun hooks. */
  var __BUN_INIT: BunInit | undefined;
}

/** Looks `command` up in the directories of `options.PATH` (default: the process's), returning the first executable regular file; a command that names a path (it holds a `/`) is that file alone, resolved against the working directory, as the `which` command treats one. */
function which(command: string, options: WhichOptions = {}): string | null {
  const candidates = command.includes("/")
    ? [path.resolve(command)]
    : (options.PATH ?? process.env["PATH"] ?? "")
        .split(path.delimiter)
        .map((directory) => path.join(directory, command));
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Not here: try the next candidate, as a shell does.
    }
  }

  return null;
}

/** Bun.hash is a 64-bit non-cryptographic hash; callers use it for cache keys, so any stable 64-bit value will do. */
function hash(data: string | Uint8Array, seed = 0): bigint {
  const digest = createHash("sha1")
    .update(String(seed))
    .update(typeof data === "string" ? data : Buffer.from(data))
    .digest();

  return Buffer.from(digest).readBigUInt64LE(0);
}

/** A web stream of a process's output that is also read whole by `text()`, as Bun's subprocess streams are. */
class OutputStream extends ReadableStream<Uint8Array> {
  async text(): Promise<string> {
    return new Response(this).text();
  }
}

/** The output stream over a Node readable, or null when the process did not pipe it. */
function toWebStream(readable: Readable | null): SubprocessOutput | null {
  if (readable === null) {
    return null;
  }

  return new OutputStream({
    start(controller) {
      readable.on("data", (chunk: Uint8Array) => {
        controller.enqueue(new Uint8Array(chunk));
      });
      readable.on("end", () => {
        controller.close();
      });
    },
  });
}

/** How a Bun stdio mode maps to Node's. */
function stdio(mode: StdioMode): "inherit" | "pipe" {
  return mode === "inherit" ? "inherit" : "pipe";
}

/** Whether a `Bun.spawn` first argument is the argument vector rather than an options object. */
function isArgv(command: readonly string[] | SpawnOptions): command is readonly string[] {
  return Array.isArray(command);
}

/** Starts a process the way `Bun.spawn` does: `spawn([cmd, ...args], options)` or `spawn({ cmd, ...options })`. */
function spawn(command: readonly string[] | SpawnOptions, options: SpawnOptions = {}): Subprocess {
  const merged = isArgv(command) ? options : { ...command, ...options };
  const argv = isArgv(command) ? command : command.cmd;
  const [program, ...args] = argv ?? [];
  if (program === undefined) {
    throw new TypeError("Bun.spawn needs a command");
  }
  const child = nodeSpawn(program, args, {
    cwd: merged.cwd,
    env: merged.env,
    ...(merged.argv0 === undefined ? {} : { argv0: merged.argv0 }),
    stdio: [stdio(merged.stdin), stdio(merged.stdout), stdio(merged.stderr)],
    timeout: merged.timeout,
    killSignal: merged.killSignal,
    signal: merged.signal,
  });
  // Node's spawn emits an AbortError when its signal fires, where Bun reports only the exit; any other error stays as uncaught as it is with no listener.
  if (merged.signal !== undefined) {
    child.on("error", (error: Error) => {
      if (error.name !== "AbortError") throw error;
    });
  }
  const exited = new Promise<number>((resolve) => {
    child.on("close", (code: number | null) => {
      resolve(code ?? 1);
    });
  });
  const input = child.stdin;

  return {
    pid: child.pid,
    exited,
    kill: (signal) => child.kill(signal),
    stdout: toWebStream(child.stdout),
    stderr: toWebStream(child.stderr),
    stdin:
      input === null
        ? null
        : {
            write: (data) => input.write(data),
            end: () => {
              input.end();
            },
          },
    get exitCode() {
      return child.exitCode;
    },
    get signalCode() {
      return child.signalCode;
    },
  };
}

/** A lazily read file, with the reading members of Bun's `BunFile`. */
function file(filePath: string): BunFile {
  return {
    name: filePath,
    text: async () => Promise.resolve(readFileSync(filePath, "utf8")),
    arrayBuffer: async () => Promise.resolve(new Uint8Array(readFileSync(filePath)).buffer),
    exists: async () => Promise.resolve(exists(filePath)),
  };
}

/** Blocks the thread for `milliseconds` by spinning, as `Bun.sleepSync` does for its caller. */
function sleepSync(milliseconds: number): void {
  const end = performance.now() + milliseconds;
  while (performance.now() < end) {
    // Spin: there is no blocking wait in a browser.
  }
}

/** Parses YAML text into a value of unknown shape. */
function parseYaml(text: string): unknown {
  const parsed: unknown = YAML.parse(text);

  return parsed;
}

/** Whether a file or directory exists at `filePath`. */
function exists(filePath: string): boolean {
  try {
    statSync(filePath);

    return true;
  } catch {
    return false;
  }
}

/**
 * A `Bun.FetchSession`: the CLI makes one with the TLS options of its connections (its root certificates, those it was told to add and its client certificate) and sends each request through its `fetch`. The session's requests are the global `fetch`'s, read when each is made so a relay the runner installs carries them too, each with the session's `tls` option unless it names its own, so a run whose machine makes connections of its own presents them as the session would. The browser makes the connections with its own certificate store, which no script can change, so for it the option is not read.
 */
class FetchSession {
  readonly #tls: unknown;

  constructor(options?: unknown) {
    this.#tls =
      typeof options === "object" && options !== null ? Reflect.get(options, "tls") : undefined;
  }

  readonly fetch: typeof fetch = async (input, init) => {
    if (this.#tls === undefined || (init !== undefined && Reflect.has(init, "tls"))) {
      return globalThis.fetch(input, init);
    }
    // Bun's `tls` option is not in the standard `RequestInit`.
    const withTls: RequestInit = { ...init };
    Reflect.set(withTls, "tls", this.#tls);

    return globalThis.fetch(input, withTls);
  };
}

/** Returns true when `value` is a Promise or custom thenable exposing a callable `.then`. */
function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof Reflect.get(value, "then") === "function"
  );
}

// JS engines do not expose synchronous Promise state without attaching handlers that alter unhandled-rejection behaviour, so reporting thenables as "pending" safely takes callers' standard async path while non-thenables resolve immediately as "fulfilled".
function peek<T>(value: T): T {
  return value;
}
peek.status = (value: unknown): BunPeekStatus => (isThenable(value) ? "pending" : "fulfilled");

/** The implemented members. */
function createImplementation(init: Readonly<BunInit> = {}): BunApi {
  return {
    version: BUN_VERSION,
    stringWidth: (text, options) => stringWidth(text, options),
    stripANSI: (text) => stripAnsi(text),
    sliceAnsi: (text, start, end) => sliceAnsi(text, start ?? 0, end),
    wrapAnsi: (text, columns, options) => wrapAnsi(text, columns, options),
    semver: {
      satisfies: (version, range) => semver.satisfies(version, range),
      order: (a, b) => semver.compare(a, b),
    },
    hash,
    which,
    deepEquals: (a, b) => isDeepStrictEqual(a, b),
    sleepSync,
    gzipSync: (data) => gzipSync(bytesOf(data)),
    gunzipSync: (data) => gunzipSync(bytesOf(data)),
    zstdDecompressSync: (data) => Buffer.from(zstdDecompressBytes(bytesOf(data))),
    zstdDecompress: async (data) =>
      Promise.resolve(Buffer.from(zstdDecompressBytes(bytesOf(data)))),
    gc: () => undefined,
    spawn,
    file,
    unsafe: {},
    ...(init.ant === undefined ? {} : { ant: init.ant }),
    YAML: {
      parse: (text) => parseYaml(text),
      stringify: (value, _replacer, indent) =>
        YAML.stringify(value, {
          indent: typeof indent === "number" ? indent : DEFAULT_YAML_INDENT,
        }),
    },
    stdin: {
      stream: () => webStream(process.stdin),
      text: async () => new Response(webStream(process.stdin)).text(),
    },
    FetchSession,
    isStandaloneExecutable: init.isStandaloneExecutable ?? false,
    main: process.argv[1],
    peek,
  };
}

/**
 * What `input` carries, as Bun's `stdin.stream()` gives standard input: each chunk as bytes, closed when `input` ends. A standard input that ends at once gives a stream that closes at once; one the host keeps open gives what the host writes as it writes it.
 * @param input - The readable to read, the process's standard input for `Bun.stdin`.
 */
export function webStream(input: Readable): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      input.on("data", (chunk: Buffer | string) => {
        controller.enqueue(new Uint8Array(Buffer.from(chunk)));
      });
      input.on("end", () => {
        controller.close();
      });
    },
  });
}

/** Property names a runtime probes on any object and expects to be absent rather than a function; `diff` is an optional namespace whose presence makes the CLI call `Bun.diff.lines` instead of falling back to JS diff. */
const PROBED = new Set<string | symbol>([
  "then",
  "toJSON",
  "$$typeof",
  "asymmetricMatch",
  "nodeType",
  "diff",
]);

/**
 * Creates the `Bun` global: the implemented members as `BunApi` describes, and for every other property name a function that throws `Bun.<name> is not available in the browser shim`.
 * @returns A new global object; `installBunShim` assigns one to `globalThis.Bun`.
 */
export function createBunGlobal(init: Readonly<BunInit> = globalThis.__BUN_INIT ?? {}): BunApi {
  const implemented = createImplementation(init);

  return new Proxy(implemented, {
    get(target, property, receiver): unknown {
      if (property in target || PROBED.has(property) || typeof property === "symbol") {
        return Reflect.get(target, property, receiver);
      }

      return (): never => {
        throw new Error(`Bun.${property} is not available in the browser shim`);
      };
    },
  });
}

/**
 * Defines `globalThis.Bun` as `createBunGlobal(init)`.
 * @returns The installed global.
 */
export function installBunShim(init?: Readonly<BunInit>): BunApi {
  const bun = createBunGlobal(init);
  Reflect.set(globalThis, "Bun", bun);

  return bun;
}

installBunShim();
