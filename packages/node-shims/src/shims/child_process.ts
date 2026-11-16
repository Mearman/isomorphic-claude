/**
 * Node's `child_process` for the browser: there is no operating system to start programs on, so a spawn runs a JavaScript implementation of the program over the in-memory file system. Provided: a small POSIX-style shell (`bash`, `sh`; see `child_process/shell.ts`), a ripgrep subset (`rg`), coreutils basics, and stubs for git, ps and tmux that report "not available" the way the real ones would. The programs live in `child_process/`.
 */
import { Buffer } from "buffer";
import EventEmitter from "./events.ts";
import type { Listener } from "./events.ts";
import { hostLog } from "./host-log.ts";
import type { RunOptions } from "./child_process/shell.ts";
import { runProgram } from "./child_process/shell.ts";
import { fdDuplicateWriter } from "./fs/descriptors.ts";
import { Readable, Writable } from "./stream.ts";

/** A standard stream setting: only "pipe" (and its default and "overlapped") creates a stream, as in Node. */
export type StdioValue = string | number | null | undefined;

/** The options of the spawn functions that the shim reads. */
export interface SpawnOptions extends RunOptions {
  stdio?: StdioValue | readonly StdioValue[];
  /** Text handed to the program as its standard input (`spawnSync` only). */
  input?: string | undefined;
  /** An encoding name makes the results text; "buffer" or none leaves Buffers (`spawnSync`, `execFile`). */
  encoding?: string | null | undefined;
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

  connected = false;

  spawnfile: string;

  spawnargs: string[];

  private readonly replayed = new Map<string | symbol, readonly unknown[]>();

  constructor(pid: number, command: string, args: readonly string[], streams: ChildStreams) {
    super();
    this.pid = pid;
    this.stdout = streams.stdout;
    this.stderr = streams.stderr;
    this.stdin = streams.stdin;
    this.spawnfile = command;
    this.spawnargs = [command, ...args];
  }

  /** Always succeeds without effect: programs run to completion at once. */
  kill(): boolean {
    return true;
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

/** The text of a chunk written to a child's standard input. */
function chunkText(chunk: unknown): string {
  if (typeof chunk === "string") return chunk;

  return chunk instanceof Uint8Array ? Buffer.from(chunk).toString() : String(chunk);
}

/** Whether a value is an argument list rather than an options object. */
function isArgumentList(value: unknown): value is readonly string[] {
  return Array.isArray(value);
}

/** Splits the arguments of a spawn call: the argument list is optional, and an options object may stand in its place. */
function normalise(
  args: readonly string[] | SpawnOptions | undefined,
  options: SpawnOptions | undefined,
): { args: readonly string[]; options: SpawnOptions } {
  if (isArgumentList(args)) return { args, options: options ?? {} };

  return { args: [], options: args ?? {} };
}

/** Starts a program: it runs to completion in a later task (after the caller has attached listeners and written its input), its output is pushed to `stdout` and `stderr`, and then `exit` and `close` follow. A program that cannot be started ends the standard streams, destroys standard input, and emits `error` then `close`, as Node does, so a reader waiting for the end of stdout never waits for ever. */
export function spawn(
  command: string,
  args?: readonly string[],
  options?: SpawnOptions,
): ChildProcess;
export function spawn(command: string, options?: SpawnOptions): ChildProcess;
export function spawn(
  command: string,
  second?: readonly string[] | SpawnOptions,
  third?: SpawnOptions,
): ChildProcess {
  const { args, options } = normalise(second, third);
  hostLog(`spawn ${command} ${JSON.stringify(args).slice(0, SPAWN_LOG_ARGS)}`);
  const pid = nextPid++;
  let inputText = "";
  const stdin = new Writable({
    write: (chunk, _encoding, done) => {
      inputText += chunkText(chunk);
      done();
    },
  });
  const child = new ChildProcess(pid, command, args, {
    stdout: isPiped(options.stdio, 1) ? new TracedReadable(`cp${String(pid)} stdout`) : null,
    stderr: isPiped(options.stdio, 2) ? new TracedReadable(`cp${String(pid)} stderr`) : null,
    stdin: isPiped(options.stdio, 0) ? stdin : null,
  });
  // The parent may close its descriptors as soon as the spawn call returns, while the program runs later: the child keeps its own copy of each, as on a real system.
  const outFd = descriptorOf(options.stdio, 1);
  const errFd = descriptorOf(options.stdio, 2);
  const outFile = outFd === undefined ? undefined : fdDuplicateWriter(outFd);
  const errFile = errFd === undefined ? undefined : fdDuplicateWriter(errFd);
  globalThis.process.nextTick(() => {
    child.emit("spawn");
    setTimeout(() => {
      let code: number;
      try {
        code = runProgram(command, args, options, {
          out: (text) => {
            if (outFile) outFile(encoder.encode(text));
            else child.stdout?.push(Buffer.from(encoder.encode(text)));
          },
          err: (text) => {
            if (errFile) errFile(encoder.encode(text));
            else child.stderr?.push(Buffer.from(encoder.encode(text)));
          },
          stdinText: () => inputText,
        });
      } catch (error) {
        child.stdout?.push(null);
        child.stderr?.push(null);
        child.exitCode = FAILED_SPAWN_EXIT_CODE;
        if (child.stdin && !child.stdin.destroyed) child.stdin.destroy();
        child.emit("error", error);
        setTimeout(() => {
          child.emit("close", FAILED_SPAWN_EXIT_CODE, null);
        }, 0);

        return;
      }
      child.stdout?.push(null);
      child.stderr?.push(null);
      child.exitCode = code;
      // A finished process closes its standard input, which waiters rely on.
      if (child.stdin && !child.stdin.destroyed) child.stdin.destroy();
      child.emit("exit", code, null);
      setTimeout(() => {
        child.emit("close", code, null);
      }, 0);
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
  command: string,
  second?: readonly string[] | SpawnOptions,
  third?: SpawnOptions,
): SpawnSyncResult {
  const { args, options } = normalise(second, third);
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
  const { args, options } = normalise(second, third);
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

/** The error an `execFile` callback receives for a program that exits with a non-zero status. */
class ExecFailed extends Error {
  code: number;

  constructor(command: string, stderr: Buffer | string, code: number) {
    super(`Command failed: ${command}\n${String(stderr)}`);
    this.code = code;
  }
}

/** The child `execFile` returns: it only carries `kill` and two empty streams, because the program has already run when the callback is scheduled. */
class ExecChild extends EventEmitter {
  stdout = new Readable({ read: () => undefined });

  stderr = new Readable({ read: () => undefined });

  kill(): boolean {
    return true;
  }
}

/** Runs a program to completion at once and calls back on the next tick with the error (the spawn error, or a `Command failed` error with the exit status as `code`), the standard output and the standard error, as text unless the options ask for "buffer". */
export function execFile(command: string, callback?: ExecCallback): ExecChild;
export function execFile(
  command: string,
  args: readonly string[],
  callback?: ExecCallback,
): ExecChild;
export function execFile(
  command: string,
  args: readonly string[],
  options: SpawnOptions,
  callback?: ExecCallback,
): ExecChild;
export function execFile(
  command: string,
  second?: readonly string[] | ExecCallback,
  third?: SpawnOptions | ExecCallback,
  fourth?: ExecCallback,
): ExecChild {
  const args = isArgumentList(second) ? second : [];
  const options = typeof third === "object" ? third : {};
  const callback = [second, third, fourth].find(
    (value): value is ExecCallback => typeof value === "function",
  );
  const result = spawnSync(command, args, { ...options, encoding: options.encoding ?? "utf8" });
  globalThis.process.nextTick(() => {
    const failure =
      result.error instanceof Error
        ? result.error
        : result.status !== null && result.status !== 0
          ? new ExecFailed(command, result.stderr, result.status)
          : null;
    callback?.(failure, result.stdout, result.stderr);
  });

  return new ExecChild();
}

/** Runs a command line through `/bin/sh -c` with `execFile`. */
export function exec(command: string, callback?: ExecCallback): ExecChild;
export function exec(command: string, options: SpawnOptions, callback?: ExecCallback): ExecChild;
export function exec(
  command: string,
  second?: SpawnOptions | ExecCallback,
  third?: ExecCallback,
): ExecChild {
  return typeof second === "function"
    ? execFile("/bin/sh", ["-c", command], {}, second)
    : execFile("/bin/sh", ["-c", command], second ?? {}, third);
}

/** Always throws: there is no process to fork. */
export function fork(): never {
  throw new Error("child_process.fork is not available in the browser shim");
}

export default { ChildProcess, spawn, spawnSync, execFile, execFileSync, exec, execSync, fork };
