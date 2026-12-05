/**
 * The `process` object for the browser. The host page sets `globalThis.__PROCESS_INIT = { argv, env, cwd, tty }` before the bundle loads. Creating the object is separate from installing it: `createProcess` has no effect on the page, `installProcess` (run by `process-global.ts`) makes it the global `process` and patches the other globals the CLI expects.
 */
import { BUN_VERSION } from "../bun/bun-version.ts";
import { bunRequestInit } from "./bun-fetch.ts";
import { Buffer } from "buffer";
import { toBuffer } from "./bytes.ts";
import EventEmitter from "./events.ts";
import { isChild, signalChild } from "./child_process/pids.ts";
import { signalNameOf } from "./child_process/start.ts";
import { hostInfo } from "./provider.ts";
import { Readable, Writable } from "./stream.ts";

/** The standard output and error text collected when the process has no terminal. */
export interface ProcessOutput {
  stdout: string;
  stderr: string;
}

/** What the host sets in `__PROCESS_INIT`. */
export interface ProcessInit {
  argv?: string[];
  /** The path of the executable the process presents itself as started from, as `process.execPath`. */
  execPath?: string;
  /** Programs embedded in the executable that `child_process` dispatches when spawned as `process.execPath` with matching `argv0`. */
  embeddedPrograms?: readonly string[];
  env?: Record<string, string | undefined>;
  cwd?: string;
  /** Present for a terminal session: the size of the terminal in cells. */
  tty?: { cols?: number; rows?: number };
  /** For a process with no terminal: `"open"` keeps standard input open, fed through `__STDIN_PUSH` and ended by `__STDIN_END`, as a pipe from a host that writes to it while the process runs; absent, standard input ends at once. */
  stdin?: "open";
}

declare global {
  /** Set by the host page before the bundle loads. */
  var __PROCESS_INIT: ProcessInit | undefined;
  /** What the process wrote to standard output and error when it has no terminal; the page also appends to it. */
  var __OUT: ProcessOutput | undefined;
  /** The page's appended log lines, each prefixed with the seconds since load. */
  var __LOGS: string[] | undefined;
  /** Appends a line to `__LOGS`, cut to a fixed length. */
  var __LOG: ((message: unknown) => void) | undefined;
  /** The exit code, set by `process.exit` so the page can end the run. */
  var __EXIT: number | undefined;
  /** Terminal sessions and open standard input: how the page feeds the process's input. */
  var __STDIN_PUSH: ((bytes: Uint8Array) => boolean) | undefined;
  /** Open standard input: how the page ends it, as a writer closing its end of a pipe. */
  var __STDIN_END: (() => void) | undefined;
  /** Terminal sessions: where the process's terminal output goes, set by the page. */
  var __TTY_WRITE: ((bytes: Uint8Array) => void) | undefined;
  /** Terminal sessions: how the page reports a new terminal size. */
  var __TTY_RESIZE: ((cols: number, rows: number) => void) | undefined;
}

/** The parts of the global object `createProcess` reads and writes. */
export interface ProcessHost {
  __OUT?: ProcessOutput | undefined;
  __EXIT?: number | undefined;
  __STDIN_PUSH?: ((bytes: Uint8Array) => boolean) | undefined;
  __STDIN_END?: (() => void) | undefined;
  __TTY_WRITE?: ((bytes: Uint8Array) => void) | undefined;
  __TTY_RESIZE?: ((cols: number, rows: number) => void) | undefined;
}

/** A timer function of the page, whatever it returns. */
type Handler = (...args: readonly never[]) => void;

/** The parts of the global object `installProcess` replaces. */
export interface InstallHost extends ProcessHost {
  __LOG?: ((message: unknown) => void) | undefined;
  __LOGS?: string[] | undefined;
  process: unknown;
  global: unknown;
  Buffer: unknown;
  fetch?: typeof globalThis.fetch | undefined;
  setTimeout: (handler: Handler, ms?: number, ...args: readonly unknown[]) => unknown;
  clearTimeout: (id: never) => void;
  setInterval: (handler: Handler, ms?: number, ...args: readonly unknown[]) => unknown;
  clearInterval: (id: never) => void;
  setImmediate: unknown;
  clearImmediate: unknown;
}

/** The version of Node the shim reports. */
const NODE_VERSION = "24.19.0";

const MS_PER_SECOND = 1000;
const NS_PER_MS = 1e6;
const DEFAULT_TTY_COLS = 100;
const DEFAULT_TTY_ROWS = 30;
const PLAIN_COLUMNS = 120;
const COLOR_DEPTH = 24;
const DEFAULT_COLORS = 16;
const FIXED_RSS = 1e8;
const LOG_LIMIT = 200;
const LOG_DECIMALS = 2;
const UMASK = 0o022;
const STDIN_FD = 0;
const STDOUT_FD = 1;
const STDERR_FD = 2;

/** `value` unless it is missing, zero or NaN, as `value || fallback` reads it for a number. */
function orDefault(value: number | undefined, fallback: number): number {
  return value === undefined || value === 0 || Number.isNaN(value) ? fallback : value;
}

/** The error `process.exit` throws: the page ends the run when it sees `__exit`. */
export class ProcessExit extends Error {
  readonly __exit: number;

  constructor(code: number) {
    super(`process.exit(${String(code)})`);
    this.__exit = code;
  }
}

/** The text a stream kind of the sink collects under. */
type SinkName = keyof ProcessOutput;

/** A standard stream of a process with no terminal: it appends what is written to the host's `__OUT`. */
export class PlainOutput extends Writable {
  isTTY = false;

  columns = PLAIN_COLUMNS;

  fd: number;

  constructor(host: ProcessHost, name: SinkName, fd: number) {
    super({
      write(chunk, _encoding, next) {
        // Nothing a process writes after its exit is seen, as in Node, where nothing runs then.
        if (host.__EXIT !== undefined) {
          next();

          return;
        }
        host.__OUT ??= { stdout: "", stderr: "" };
        host.__OUT[name] += toBuffer(chunk).toString();
        next();
      },
    });
    this.fd = fd;
  }
}

/** A standard stream of a process with a terminal: it hands the bytes to the host's terminal emulator. */
export class TerminalOutput extends Writable {
  isTTY = true;

  fd: number;

  columns: number;

  rows: number;

  private readonly size: { cols: number; rows: number };

  constructor(host: ProcessHost, fd: number, size: Readonly<{ cols: number; rows: number }>) {
    super({
      write(chunk, _encoding, next) {
        if (host.__EXIT !== undefined) {
          next();

          return;
        }
        host.__TTY_WRITE?.(toBuffer(chunk));
        next();
      },
    });
    this.fd = fd;
    this.size = size;
    this.columns = size.cols;
    this.rows = size.rows;
  }

  getWindowSize = (): [number, number] => [this.size.cols, this.size.rows];

  hasColors = (count = DEFAULT_COLORS): boolean => count <= 2 ** COLOR_DEPTH;

  getColorDepth = (): number => COLOR_DEPTH;

  /** Moves the cursor to column `x` (and row `y` when given), as the terminal's escape sequence does. */
  cursorTo = (x: number, y?: number, callback?: () => void): boolean => {
    this.write(
      y === undefined ? `\u001B[${String(x + 1)}G` : `\u001B[${String(y + 1)};${String(x + 1)}H`,
    );
    callback?.();

    return true;
  };

  moveCursor = (dx: number, dy: number, callback?: () => void): boolean => {
    if (dx !== 0) this.write(`\u001B[${String(Math.abs(dx))}${dx < 0 ? "D" : "C"}`);
    if (dy !== 0) this.write(`\u001B[${String(Math.abs(dy))}${dy < 0 ? "A" : "B"}`);
    callback?.();

    return true;
  };

  /** Clears the line: before the cursor for a negative direction, after it for a positive one, else all of it. */
  clearLine = (direction: number, callback?: () => void): boolean => {
    this.write(direction < 0 ? "\u001B[1K" : direction > 0 ? "\u001B[0K" : "\u001B[2K");
    callback?.();

    return true;
  };

  clearScreenDown = (callback?: () => void): boolean => {
    this.write("\u001B[0J");
    callback?.();

    return true;
  };
}

/** The standard input of a terminal session: keystrokes arrive through `__STDIN_PUSH`. */
export class TerminalInput extends Readable {
  isTTY = true;

  fd = STDIN_FD;

  isRaw = false;

  setRawMode = (on: unknown): this => {
    this.isRaw = Boolean(on);

    return this;
  };

  ref = (): this => this;

  unref = (): this => this;
}

/** The standard input of a process with no terminal: it ends at once, or, when it is open, carries what the host pushes until the host ends it. */
export class PlainInput extends Readable {
  isTTY = false;

  fd = STDIN_FD;

  constructor(open = false) {
    super({
      read() {
        if (!open) this.push(null);
      },
    });
  }

  setRawMode = (): void => undefined;

  ref = (): void => undefined;

  unref = (): void => undefined;
}

/** `process.hrtime`: seconds and nanoseconds since load, or the difference from `previous`; `.bigint()` gives nanoseconds. */
function hrtime(previous?: readonly [number, number]): [number, number] {
  const now = performance.now();
  const seconds = Math.floor(now / MS_PER_SECOND);
  const nanoseconds = Math.floor((now % MS_PER_SECOND) * NS_PER_MS);

  return previous ? [seconds - previous[0], nanoseconds - previous[1]] : [seconds, nanoseconds];
}

hrtime.bigint = (): bigint => BigInt(Math.floor(performance.now() * NS_PER_MS));

/** `process.memoryUsage`: a fixed plausible figure; `.rss()` gives the resident size. */
function memoryUsage(): {
  rss: number;
  heapTotal: number;
  heapUsed: number;
  external: number;
  arrayBuffers: number;
} {
  return { rss: FIXED_RSS, heapTotal: 5e7, heapUsed: 3e7, external: 1e6, arrayBuffers: 1e5 };
}

memoryUsage.rss = (): number => FIXED_RSS;

/** The `process` the shim provides: an emitter with Node's fields. Its methods are arrow properties because the CLI passes them around unbound. */
export class ShimProcess extends EventEmitter {
  /** Node's `process` reads as `[object process]`, which libraries test to tell Node from a browser (axios offers its Node http adapter only then). */
  readonly [Symbol.toStringTag] = "process";

  title = "node";

  version = `v${NODE_VERSION}`;

  versions = { bun: BUN_VERSION, node: NODE_VERSION, v8: "13.6.0" };

  get arch(): string {
    return hostInfo().arch;
  }

  get platform(): string {
    return hostInfo().platform;
  }

  release = { name: "node" };

  argv: string[];

  execArgv: string[] = [];

  execPath: string;

  pid = 1;

  ppid = 0;

  exitCode: number | undefined = undefined;

  env: Record<string, string | undefined>;

  hrtime = hrtime;

  memoryUsage = memoryUsage;

  /** The memory the host limits the process to; zero is Node's answer when there is no limit or it is unknown. */
  constrainedMemory = (): number => 0;

  features: Record<string, never> = {};

  config = { variables: {} };

  stdout: TerminalOutput | PlainOutput;

  stderr: TerminalOutput | PlainOutput;

  stdin: TerminalInput | PlainInput;

  allowedNodeEnvironmentFlags = new Set<string>();

  private directory: string;

  private readonly started = performance.now();

  /** Builds the process for `init`. Output goes to `host.__OUT`, or to `host.__TTY_WRITE` in a terminal session (`init.tty`), which also installs `host.__STDIN_PUSH` and `host.__TTY_RESIZE`; with no terminal, standard input ends at once unless `init.stdin` is `"open"`, which installs `host.__STDIN_PUSH` and `host.__STDIN_END`; `exit` records the code in `host.__EXIT` and throws a `ProcessExit`. */
  constructor(init: ProcessInit, host: ProcessHost) {
    super();
    this.directory = init.cwd ?? "/work";
    this.argv = init.argv ?? ["node", "cli"];
    this.execPath = init.execPath ?? "/usr/local/bin/node";
    this.env = init.env ?? {};
    const size = init.tty
      ? {
          cols: orDefault(init.tty.cols, DEFAULT_TTY_COLS),
          rows: orDefault(init.tty.rows, DEFAULT_TTY_ROWS),
        }
      : null;
    if (size) {
      const out = new TerminalOutput(host, STDOUT_FD, size);
      const err = new TerminalOutput(host, STDERR_FD, size);
      const input = new TerminalInput({ read: () => undefined });
      host.__STDIN_PUSH = (bytes) => input.push(Buffer.from(bytes));
      host.__TTY_RESIZE = (cols, rows) => {
        size.cols = cols;
        size.rows = rows;
        for (const output of [out, err]) {
          output.columns = cols;
          output.rows = rows;
        }
        out.emit("resize");
      };
      this.stdout = out;
      this.stderr = err;
      this.stdin = input;
    } else {
      this.stdout = new PlainOutput(host, "stdout", STDOUT_FD);
      this.stderr = new PlainOutput(host, "stderr", STDERR_FD);
      const input = new PlainInput(init.stdin === "open");
      if (init.stdin === "open") {
        host.__STDIN_PUSH = (bytes) => input.push(Buffer.from(bytes));
        host.__STDIN_END = () => {
          input.push(null);
        };
      }
      this.stdin = input;
    }
    // In Node nothing runs after process.exit, so the first exit is the process's: a later one, from code that caught the first one's throw (`try { ...; process.exit(0) } catch { process.exit(1) }`), keeps that exit and its code, and emits no second `exit`.
    this.exit = (code = 0) => {
      if (host.__EXIT !== undefined) throw new ProcessExit(host.__EXIT);
      this.exitCode = code;
      this.emit("exit", code);
      host.__EXIT = code;
      throw new ProcessExit(code);
    };
  }

  cwd = (): string => this.directory;

  chdir = (directory: string): void => {
    this.directory = directory;
  };

  umask = (): number => UMASK;

  uptime = (): number => (performance.now() - this.started) / MS_PER_SECOND;

  cpuUsage = (): { user: number; system: number } => ({ user: 1000, system: 500 });

  resourceUsage = (): Record<string, never> => ({});

  nextTick = <A extends readonly unknown[]>(
    callback: (...args: A) => unknown,
    ...args: A
  ): void => {
    queueMicrotask(() => {
      callback(...args);
    });
  };

  emitWarning = (): void => undefined;

  getuid = (): number => hostInfo().uid;

  geteuid = (): number => hostInfo().uid;

  getgid = (): number => hostInfo().gid;

  getegid = (): number => hostInfo().gid;

  /**
   * Sends a signal to a child the `child_process` shim started (a negative pid names its group). A pid it did not start is not one this process could signal, and the call reports success without effect.
   * @throws TypeError - ERR_UNKNOWN_SIGNAL for a signal the provider does not carry.
   */
  kill = (pid: number, signal?: string | number): boolean => {
    const name = signal === 0 ? undefined : signalNameOf(signal);
    if (!isChild(pid)) return true;
    if (name === undefined) return true;

    return signalChild(pid, name);
  };

  /** Records `code`, emits `exit` and throws a `ProcessExit`: the page ends the run when it sees it. Assigned in the constructor, where the host is known. */
  exit: (code?: number) => never;

  abort = (): never => {
    throw new Error("abort");
  };

  binding = (): Record<string, never> => ({});

  getBuiltinModule = (): undefined => undefined;
}

/** Builds the `process` object for `init` against `host`; see `ShimProcess`. */
export function createProcess(init: ProcessInit, host: ProcessHost): ShimProcess {
  return new ShimProcess(init, host);
}

/** The `process` of this page, built from `__PROCESS_INIT`. */
const shimProcess = createProcess(globalThis.__PROCESS_INIT ?? {}, globalThis);

/** What a timer returns in Node: an object with `ref`, `unref`, `hasRef` and `refresh`, where the browser returns a number. */
class Timeout {
  readonly id: unknown;

  private readonly clear: (id: never) => void;

  constructor(id: unknown, clear: (id: never) => void) {
    this.id = id;
    this.clear = clear;
  }

  ref = (): this => this;

  unref = (): this => this;

  hasRef = (): boolean => true;

  refresh = (): this => this;

  close = (): this => {
    Reflect.apply(this.clear, undefined, [this.id]);

    return this;
  };

  [Symbol.toPrimitive](): unknown {
    return this.id;
  }
}

/**
 * Makes `process` the global process and gives `host` the other globals the CLI expects: `__LOG` (and `fetch` logging through it), Node-style timer objects, `global` and `Buffer`.
 */
export function installProcess(host: InstallHost, installed: ShimProcess = shimProcess): void {
  host.__LOG = (message) => {
    host.__LOGS ??= [];
    host.__LOGS.push(
      `${(performance.now() / MS_PER_SECOND).toFixed(LOG_DECIMALS)} ${String(message).slice(0, LOG_LIMIT)}`,
    );
  };
  const originalFetch = host.fetch?.bind(host);
  if (originalFetch) {
    host.fetch = async (input, init) => {
      const target = typeof input === "string" || input instanceof URL ? String(input) : input.url;
      host.__LOG?.(`fetch ${init?.method ?? "GET"} ${target}`);

      return originalFetch(input, await bunRequestInit(init));
    };
  }
  host.process = installed;
  const originals = {
    setTimeout: host.setTimeout.bind(host),
    clearTimeout: host.clearTimeout.bind(host),
    setInterval: host.setInterval.bind(host),
    clearInterval: host.clearInterval.bind(host),
  };
  const idOf = (timer: unknown): unknown => (timer instanceof Timeout ? timer.id : timer);
  host.setTimeout = (handler, ms, ...args) =>
    new Timeout(originals.setTimeout(handler, ms, ...args), originals.clearTimeout);
  host.clearTimeout = (timer: unknown) => {
    Reflect.apply(originals.clearTimeout, undefined, [idOf(timer)]);
  };
  host.setInterval = (handler, ms, ...args) =>
    new Timeout(originals.setInterval(handler, ms, ...args), originals.clearInterval);
  host.clearInterval = (timer: unknown) => {
    Reflect.apply(originals.clearInterval, undefined, [idOf(timer)]);
  };
  host.setImmediate = (handler: Handler, ...args: readonly unknown[]) =>
    new Timeout(originals.setTimeout(handler, 0, ...args), originals.clearTimeout);
  host.clearImmediate = (timer: unknown) => {
    Reflect.apply(originals.clearTimeout, undefined, [idOf(timer)]);
  };
  host.global = host;
  host.Buffer = Buffer;
  // Node has no XMLHttpRequest. A library that finds one prefers it to Node's http (axios picks its XHR adapter first), and an XHR goes past the runner's relays, which stand in for fetch and Node's http only, so the browser refuses it across origins.
  Object.defineProperty(host, "XMLHttpRequest", {
    value: undefined,
    writable: true,
    configurable: true,
  });
}

export default shimProcess;
