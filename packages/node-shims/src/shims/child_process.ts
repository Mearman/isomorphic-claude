/**
 * Node's `child_process` for the browser: there is no operating system to start programs on, so a spawn runs a JavaScript implementation of the program over the in-memory file system. Provided: a small POSIX-style shell (`bash`, `sh`; see `child_process/shell.ts`), a ripgrep subset (`rg`), coreutils basics, and stubs for git, ps and tmux that report "not available" the way the real ones would. The programs live in `child_process/`.
 */
import { Buffer } from "buffer";
import path from "path-browserify";
import EventEmitter from "./events.ts";
import type { Listener } from "./events.ts";
import { hostLog } from "./host-log.ts";
import { forgetChild, registerChild } from "./child_process/pids.ts";
import type { RunOptions } from "./child_process/run.ts";
import { runProgram } from "./child_process/run.ts";
import { signalNameOf, startProgram } from "./child_process/start.ts";
import type { Started } from "./child_process/start.ts";
import type { SignalName } from "providers-contract/process-constants.ts";
import { fdDuplicateWriter } from "./fs.ts";
import { Readable, Writable } from "./stream.ts";
import { promisify } from "./util.ts";

/** A standard stream setting: only "pipe" (and its default and "overlapped") creates a stream, as in Node. */
export type StdioValue = string | number | null | undefined;

/** The options of the spawn functions that the shim reads. */
export interface SpawnOptions extends RunOptions {
  stdio?: StdioValue | readonly StdioValue[];
  /** Text handed to the program as its standard input (`spawnSync` only). */
  input?: string | undefined;
  /** An encoding name makes the results text; "buffer" or none leaves Buffers (`spawnSync`, `execFile`). */
  encoding?: string | null | undefined;
  /** The name the program is started under (its `argv[0]`); when configured via `__PROCESS_INIT.embeddedPrograms`, starting `process.execPath` with that `argv0` runs the embedded program. */
  argv0?: string | undefined;
  /** Runs the command line through a shell, as Node does: `true` is `/bin/sh`, a string names the shell, and the command and its arguments are joined with spaces into the one line it is given with `-c`. Claude Code starts its hook commands this way. */
  shell?: boolean | string | undefined;
  /** Kills the program with `killSignal` once it has run this long, in milliseconds, as Node's `spawn` does. Zero or unset: never. */
  timeout?: number | undefined;
  /** The signal a timeout, an abort or an exceeded `maxBuffer` of `execFile` sends. Default SIGTERM. */
  killSignal?: string | number | undefined;
  /** Kills the program with `killSignal` when it aborts, and emits an `AbortError` as Node's `spawn` does; one already aborted stops the program before it starts. */
  signal?: AbortSignal | undefined;
}

/** The result of `spawnSync`. When the program could not be started, `status` is null and `error` is set. */
export interface SpawnSyncResult {
  pid: number;
  status: number | null;
  signal: null;
  stdout: Buffer | string;
  stderr: Buffer | string;
  output?: (string | null)[];
  error?: Error;
}

/** The completion callback of `exec` and `execFile`. */
export type ExecCallback = (
  error: Error | null,
  stdout: Buffer | string,
  stderr: Buffer | string,
) => void;

const FIRST_PID = 4000;
const SPAWN_LOG_ARGS = 120;
const RG_LOG_ARGS = 700;
const FAILED_SPAWN_EXIT_CODE = -2;
const REPLAYED_EVENTS = new Set<string | symbol>(["exit", "close", "spawn"]);

let nextPid = FIRST_PID;

const encoder = new TextEncoder();

/** A readable standard stream that logs each listener registration, as a debug trace of how the CLI reads a child. */
class TracedReadable extends Readable {
  private readonly label: string;

  constructor(label: string) {
    super({ read: () => undefined });
    this.label = label;
  }

  override on(type: string | symbol, listener: Listener): this {
    hostLog(`${this.label} on ${String(type)}`);

    return super.on(type, listener);
  }
}

/**
 * A running (or finished) child. A real process takes real time to end, so callers attach their `exit`, `close` and `spawn` listeners after other awaits; the child replays such an event to any listener that arrives after it was emitted.
 */
export class ChildProcess extends EventEmitter {
  pid: number;

  stdout: Readable | null;

  stderr: Readable | null;

  stdin: Writable | null;

  killed = false;

  exitCode: number | null = null;

  signalCode: string | null = null;

  connected = false;

  spawnfile: string;

  spawnargs: string[];

  private readonly replayed = new Map<string | symbol, readonly unknown[]>();

  private readonly terminate: (signal: SignalName) => boolean;

  constructor(
    pid: number,
    command: string,
    args: readonly string[],
    streams: ChildStreams,
    terminate: (signal: SignalName) => boolean,
  ) {
    super();
    this.terminate = terminate;
    this.pid = pid;
    this.stdout = streams.stdout;
    this.stderr = streams.stderr;
    this.stdin = streams.stdin;
    this.spawnfile = command;
    this.spawnargs = [command, ...args];
  }

  /**
   * Sends a signal (SIGTERM by default) to the program and what it started, and says whether there was a program left to send it to.
   * @throws TypeError - ERR_UNKNOWN_SIGNAL for a signal the provider does not carry.
   */
  kill(signal?: string | number): boolean {
    const name = signalNameOf(signal);
    if (this.exitCode !== null || this.signalCode !== null) return false;
    const sent = this.terminate(name);
    if (sent) this.killed = true;

    return sent;
  }

  ref(): this {
    return this;
  }

  unref(): this {
    return this;
  }

  override emit(type: string | symbol, ...args: readonly unknown[]): boolean {
    hostLog(`cp${String(this.pid)} emit ${String(type)}`);
    if (REPLAYED_EVENTS.has(type)) this.replayed.set(type, args);

    return super.emit(type, ...args);
  }

  override on(type: string | symbol, listener: Listener): this {
    hostLog(`cp${String(this.pid)} on ${String(type)}`);
    super.on(type, listener);
    this.replay(type, listener);

    return this;
  }

  override addListener(type: string | symbol, listener: Listener): this {
    return this.on(type, listener);
  }

  override once(type: string | symbol, listener: Listener): this {
    hostLog(`cp${String(this.pid)} once ${String(type)}`);
    if (this.replay(type, listener)) return this;

    return super.once(type, listener);
  }

  /** Schedules a listener's call for an event that has already been emitted; returns whether there was one. */
  private replay(type: string | symbol, listener: Listener): boolean {
    const args = this.replayed.get(type);
    if (!args) return false;
    queueMicrotask(() => {
      Reflect.apply(listener, undefined, args);
    });

    return true;
  }
}

/** The standard streams of a child; a stream that is not piped is null. */
interface ChildStreams {
  stdout: Readable | null;
  stderr: Readable | null;
  stdin: Writable | null;
}

/** Whether a value is a list of standard stream settings rather than one setting. */
function isStdioList(value: unknown): value is readonly StdioValue[] {
  return Array.isArray(value);
}

/** Whether the standard stream at `index` is a pipe: only "pipe" and "overlapped" create a stream, and unset means pipe. */
function isPiped(stdio: SpawnOptions["stdio"], index: number): boolean {
  const setting = isStdioList(stdio) ? stdio[index] : stdio;

  return (
    setting === undefined || setting === null || setting === "pipe" || setting === "overlapped"
  );
}

/** The file descriptor the standard stream at `index` is directed to, or undefined when it is not given as one. The CLI's Bash tool starts its shell with output descriptors of a file and reads the file afterwards. */
function descriptorOf(stdio: SpawnOptions["stdio"], index: number): number | undefined {
  const setting = isStdioList(stdio) ? stdio[index] : stdio;

  return typeof setting === "number" ? setting : undefined;
}

/** Whether a value is an argument list rather than an options object. */
function isArgumentList(value: unknown): value is readonly string[] {
  return Array.isArray(value);
}

/** What Node's `spawn` emits when its abort signal fires: an error named `AbortError` with the code `ABORT_ERR`. */
class AbortError extends Error {
  readonly code = "ABORT_ERR";

  constructor() {
    super("The operation was aborted");
    this.name = "AbortError";
  }
}

/** The shell Node runs a command line through when `shell` is `true`. */
const DEFAULT_SHELL = "/bin/sh";

/** The program a spawn in `cwd` runs: an embedded program configured via `__PROCESS_INIT.embeddedPrograms` when the process's own executable is started under that program's name, else the command as given. */
function programOf(command: string, { argv0, cwd }: Readonly<SpawnOptions>): string {
  const embedded = globalThis.__PROCESS_INIT?.embeddedPrograms;
  const own =
    argv0 !== undefined &&
    embedded?.includes(argv0) === true &&
    path.resolve(cwd ?? globalThis.process.cwd(), command) === globalThis.process.execPath;

  return own ? argv0 : command;
}

/** Splits the arguments of a spawn call: the argument list is optional, and an options object may stand in its place. With a `shell` option the program is that shell, given the command and its arguments as one line after `-c`. */
function normalise(
  command: string,
  args: readonly string[] | SpawnOptions | undefined,
  options: SpawnOptions | undefined,
): { command: string; args: readonly string[]; options: SpawnOptions } {
  const split = isArgumentList(args)
    ? { args, options: options ?? {} }
    : { args: [], options: args ?? {} };
  const { shell } = split.options;
  if (shell === undefined || shell === false) {
    return { command: programOf(command, split.options), ...split };
  }

  return {
    command: shell === true ? DEFAULT_SHELL : shell,
    args: ["-c", [command, ...split.args].join(" ")],
    options: split.options,
  };
}

/** The bytes of a chunk written to a child's standard input. */
function chunkBytes(chunk: unknown): Uint8Array<ArrayBuffer> {
  if (chunk instanceof Uint8Array) return Uint8Array.from(chunk);

  return encoder.encode(typeof chunk === "string" ? chunk : String(chunk));
}

/** The chunks as one array of bytes, or undefined when there are none. */
function joined(chunks: readonly Uint8Array<ArrayBuffer>[]): Uint8Array<ArrayBuffer> | undefined {
  if (chunks.length === 0) return undefined;
  const bytes = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }

  return bytes;
}

/**
 * Starts a program in a later task (after the caller has attached listeners and written its first input) and follows it as it runs: its output is pushed to `stdout` and `stderr` as it arrives, input written afterwards reaches it, `kill` signals it, and `exit` and `close` follow when it ends. A program that cannot be started ends the standard streams, destroys standard input, and emits `error` then `close`, as Node does, so a reader waiting for the end of stdout never waits for ever.
 */
export function spawn(
  command: string,
  args?: readonly string[],
  options?: SpawnOptions,
): ChildProcess;
export function spawn(command: string, options?: SpawnOptions): ChildProcess;
export function spawn(
  asked: string,
  second?: readonly string[] | SpawnOptions,
  third?: SpawnOptions,
): ChildProcess {
  const { command, args, options } = normalise(asked, second, third);
  hostLog(`spawn ${command} ${JSON.stringify(args).slice(0, SPAWN_LOG_ARGS)}`);
  const pid = nextPid++;
  const input: { chunks: Uint8Array<ArrayBuffer>[]; ended: boolean } = { chunks: [], ended: false };
  let started: Started | undefined;
  let pendingSignal: SignalName | undefined;
  let finished = false;
  const stdin = new Writable({
    write: (chunk, _encoding, done) => {
      const bytes = chunkBytes(chunk);
      if (started === undefined) input.chunks.push(bytes);
      else started.write(bytes);
      done();
    },
    final: (done) => {
      if (started === undefined) input.ended = true;
      else started.end();
      done();
    },
  });
  const child = new ChildProcess(
    pid,
    command,
    args,
    {
      stdout: isPiped(options.stdio, 1) ? new TracedReadable(`cp${String(pid)} stdout`) : null,
      stderr: isPiped(options.stdio, 2) ? new TracedReadable(`cp${String(pid)} stderr`) : null,
      stdin: isPiped(options.stdio, 0) ? stdin : null,
    },
    (name) => {
      if (started !== undefined) {
        started.signal(name);

        return true;
      }
      if (finished) return false;
      pendingSignal = name;

      return true;
    },
  );
  registerChild(pid, (name) => child.kill(name));
  const killSignal = options.killSignal ?? "SIGTERM";
  const timer =
    options.timeout !== undefined && options.timeout > 0
      ? setTimeout(() => {
          child.kill(killSignal);
        }, options.timeout)
      : undefined;
  const abort = options.signal;
  const onAbort = (): void => {
    child.kill(killSignal);
    child.emit("error", new AbortError());
  };
  if (abort !== undefined) {
    if (abort.aborted) globalThis.process.nextTick(onAbort);
    else abort.addEventListener("abort", onAbort, { once: true });
  }
  // The parent may close its descriptors as soon as the spawn call returns, while the program runs later: the child keeps its own copy of each, as on a real system.
  const outFd = descriptorOf(options.stdio, 1);
  const errFd = descriptorOf(options.stdio, 2);
  const outFile = outFd === undefined ? undefined : fdDuplicateWriter(outFd);
  const errFile = errFd === undefined ? undefined : fdDuplicateWriter(errFd);
  const end = (code: number | null, signal: string | null): void => {
    finished = true;
    clearTimeout(timer);
    abort?.removeEventListener("abort", onAbort);
    forgetChild(pid);
    child.stdout?.push(null);
    child.stderr?.push(null);
    child.exitCode = code;
    child.signalCode = signal;
    // A finished process closes its standard input, which waiters rely on.
    if (child.stdin && !child.stdin.destroyed) child.stdin.destroy();
  };
  const fail = (error: unknown): void => {
    end(FAILED_SPAWN_EXIT_CODE, null);
    child.emit("error", error);
    setTimeout(() => {
      child.emit("close", FAILED_SPAWN_EXIT_CODE, null);
    }, 0);
  };
  const finish = (code: number | null, signal: string | null): void => {
    end(code, signal);
    child.emit("exit", code, signal);
    setTimeout(() => {
      child.emit("close", code, signal);
    }, 0);
  };
  globalThis.process.nextTick(() => {
    child.emit("spawn");
    setTimeout(() => {
      if (pendingSignal !== undefined) {
        finish(null, pendingSignal);

        return;
      }
      try {
        started = startProgram(
          command,
          args,
          options,
          { initial: joined(input.chunks), ended: input.ended },
          {
            out: (bytes) => {
              if (outFile) outFile(bytes);
              else child.stdout?.push(Buffer.from(bytes));
            },
            err: (bytes) => {
              if (errFile) errFile(bytes);
              else child.stderr?.push(Buffer.from(bytes));
            },
            exited: (exit) => {
              finish(exit.status, exit.signal);
            },
            failed: fail,
          },
        );
      } catch (error) {
        fail(error);
      }
    }, 0);
  });

  return child;
}

/** Runs a program to completion and returns its status and output. A program that could not be started gives `status: null`, pid 0 and the `error`; the output is text when an encoding other than "buffer" is given, otherwise Buffers. */
export function spawnSync(
  command: string,
  args?: readonly string[],
  options?: SpawnOptions,
): SpawnSyncResult;
export function spawnSync(command: string, options?: SpawnOptions): SpawnSyncResult;
export function spawnSync(
  asked: string,
  second?: readonly string[] | SpawnOptions,
  third?: SpawnOptions,
): SpawnSyncResult {
  const { command, args, options } = normalise(asked, second, third);
  hostLog(
    `spawnSync ${command} ${JSON.stringify(args).slice(0, command.endsWith("rg") ? RG_LOG_ARGS : SPAWN_LOG_ARGS)}`,
  );
  let stdout = "";
  let stderr = "";
  try {
    const status = runProgram(command, args, options, {
      out: (text) => {
        stdout += text;
      },
      err: (text) => {
        stderr += text;
      },
      stdinText: () => options.input ?? "",
    });
    const text =
      options.encoding !== undefined && options.encoding !== null && options.encoding !== "buffer";

    return {
      pid: nextPid++,
      status,
      signal: null,
      stdout: text ? stdout : Buffer.from(stdout),
      stderr: text ? stderr : Buffer.from(stderr),
      output: [null, stdout, stderr],
    };
  } catch (error) {
    return {
      pid: 0,
      status: null,
      signal: null,
      error: error instanceof Error ? error : new Error(String(error)),
      stdout: Buffer.from(""),
      stderr: Buffer.from(""),
    };
  }
}

/** The error `execFileSync` throws for a program that exits with a non-zero status. */
class CommandFailed extends Error {
  status: number;

  stderr: Buffer | string;

  stdout: Buffer | string;

  constructor(command: string, result: SpawnSyncResult & { status: number }) {
    super(`Command failed: ${command}`);
    this.status = result.status;
    this.stderr = result.stderr;
    this.stdout = result.stdout;
  }
}

/** Runs a program and returns its standard output; throws the spawn error if it could not be started, and a `Command failed` error carrying `status`, `stdout` and `stderr` for a non-zero exit. */
export function execFileSync(
  command: string,
  args?: readonly string[],
  options?: SpawnOptions,
): Buffer | string;
export function execFileSync(command: string, options?: SpawnOptions): Buffer | string;
export function execFileSync(
  command: string,
  second?: readonly string[] | SpawnOptions,
  third?: SpawnOptions,
): Buffer | string {
  const { args, options } = isArgumentList(second)
    ? { args: second, options: third ?? {} }
    : { args: [], options: second ?? {} };
  const result = spawnSync(command, args, options);
  if (result.error !== undefined) throw result.error;
  if (result.status !== null && result.status !== 0) {
    throw new CommandFailed(command, { ...result, status: result.status });
  }

  return result.stdout;
}

/** Runs a command line through `/bin/sh -c` with `execFileSync`. */
export function execSync(command: string, options: SpawnOptions = {}): Buffer | string {
  return execFileSync("/bin/sh", ["-c", command], options);
}

/** What an `execFile` callback receives for a program that did not end well: the exit status as `code` (or the failure's own code), the signal that ended it, and what it wrote. */
class ExecFailed extends Error {
  code: number | string | null;

  killed: boolean;

  signal: string | null;

  cmd: string;

  stdout: Buffer | string;

  stderr: Buffer | string;

  constructor(
    command: string,
    result: Readonly<{
      code: number | string | null;
      signal: string | null;
      killed: boolean;
      stdout: Buffer | string;
      stderr: Buffer | string;
      message?: string;
    }>,
  ) {
    super(result.message ?? `Command failed: ${command}\n${String(result.stderr)}`);
    this.code = result.code;
    this.signal = result.signal;
    this.killed = result.killed;
    this.cmd = command;
    this.stdout = result.stdout;
    this.stderr = result.stderr;
  }
}

/** The chunks one output channel of an `execFile` child has delivered, and how many bytes they are. */
class Capture {
  readonly chunks: Buffer[] = [];

  bytes = 0;

  add(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.bytes += chunk.length;
  }
}

/** The options of `execFile` and `exec` beyond those of `spawn`. */
export interface ExecOptions extends SpawnOptions {
  /** The most bytes of either output channel kept; the program is killed past it. Default one mebibyte. */
  maxBuffer?: number | undefined;
}

const BYTES_PER_KIBIBYTE = 1024;
const DEFAULT_MAX_BUFFER = BYTES_PER_KIBIBYTE * BYTES_PER_KIBIBYTE;

/**
 * Runs a program to the end and calls back with the error (the spawn error, or a `Command failed` error with the exit status as `code`), the standard output and the standard error, as text unless the options ask for "buffer". It returns the child at once and does not wait: the program may run for as long as it likes and the caller's event loop goes on.
 */
export function execFile(command: string, callback?: ExecCallback): ChildProcess;
export function execFile(
  command: string,
  args: readonly string[],
  callback?: ExecCallback,
): ChildProcess;
export function execFile(
  command: string,
  args: readonly string[],
  options: ExecOptions,
  callback?: ExecCallback,
): ChildProcess;
export function execFile(
  command: string,
  second?: readonly string[] | ExecCallback,
  third?: ExecOptions | ExecCallback,
  fourth?: ExecCallback,
): ChildProcess {
  const args = isArgumentList(second) ? second : [];
  const options: ExecOptions = typeof third === "object" ? third : {};
  const callback = [second, third, fourth].find(
    (value): value is ExecCallback => typeof value === "function",
  );
  // The timeout is this function's own, so that it knows the program was killed for it.
  const child = spawn(command, args, { ...options, timeout: undefined });
  const out = new Capture();
  const err = new Capture();
  const maxBuffer = options.maxBuffer ?? DEFAULT_MAX_BUFFER;
  let timedOut = false;
  let overflowed = false;
  let called = false;
  const killSignal = options.killSignal ?? "SIGTERM";
  const text = (capture: Readonly<Capture>): Buffer | string => {
    const all = Buffer.concat(capture.chunks);

    return options.encoding === "buffer" ? all : all.toString("utf8");
  };
  const collect = (capture: Capture) => (chunk: unknown) => {
    capture.add(Buffer.from(chunkBytes(chunk)));
    if (!overflowed && capture.bytes > maxBuffer) {
      overflowed = true;
      child.kill(killSignal);
    }
  };
  child.stdout?.on("data", collect(out));
  child.stderr?.on("data", collect(err));
  const timer =
    options.timeout !== undefined && options.timeout > 0
      ? setTimeout(() => {
          timedOut = true;
          child.kill(killSignal);
        }, options.timeout)
      : undefined;
  const done = (code: number | string | null, signal: string | null, failure?: Error): void => {
    if (called) return;
    called = true;
    clearTimeout(timer);
    const stdout = text(out);
    const stderr = text(err);
    const message = overflowed
      ? "stdout maxBuffer length exceeded"
      : timedOut
        ? `Command failed: ${command}\n${String(stderr)}`
        : undefined;
    const error =
      failure ??
      (code === 0 && signal === null && !overflowed
        ? null
        : new ExecFailed(command, {
            code: overflowed ? "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" : code,
            signal,
            killed: child.killed,
            stdout,
            stderr,
            ...(message === undefined ? {} : { message }),
          }));
    callback?.(error, stdout, stderr);
  };
  child.on("error", (failure: Error) => {
    done(null, null, failure);
  });
  child.on("close", (code: number | null, signal: string | null) => {
    done(code, signal);
  });

  return child;
}

/** Runs a command line through `/bin/sh -c` with `execFile`. */
export function exec(command: string, callback?: ExecCallback): ChildProcess;
export function exec(command: string, options: ExecOptions, callback?: ExecCallback): ChildProcess;
export function exec(
  command: string,
  second?: ExecOptions | ExecCallback,
  third?: ExecCallback,
): ChildProcess {
  return typeof second === "function"
    ? execFile("/bin/sh", ["-c", command], {}, second)
    : execFile("/bin/sh", ["-c", command], second ?? {}, third);
}

/** Both output channels of a program that ended well. */
export interface ExecOutput {
  stdout: Buffer | string;
  stderr: Buffer | string;
}

/** Both output channels of the program `start` runs with a completion callback, or the callback's error, which carries them. */
async function outputOf(start: (done: ExecCallback) => ChildProcess): Promise<ExecOutput> {
  return new Promise((resolve, reject) => {
    start((error, stdout, stderr) => {
      if (error === null) resolve({ stdout, stderr });
      else reject(error);
    });
  });
}

// Node gives `exec` and `execFile` forms of their own to `util.promisify`, which resolve both channels rather than the callback's first value; callers destructure `{ stdout }` from them.
Object.defineProperty(exec, promisify.custom, {
  value: async (command: string, options: ExecOptions = {}) =>
    outputOf((done) => exec(command, options, done)),
});
Object.defineProperty(execFile, promisify.custom, {
  value: async (command: string, args: readonly string[] = [], options: ExecOptions = {}) =>
    outputOf((done) => execFile(command, args, options, done)),
});

/** Always throws: there is no process to fork. */
export function fork(): never {
  throw new Error("child_process.fork is not available in the browser shim");
}

export default { ChildProcess, spawn, spawnSync, execFile, execFileSync, exec, execSync, fork };
