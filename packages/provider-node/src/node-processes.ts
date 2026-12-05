/**
 * The processes of the node provider's `exec` capability: programs started in the background, each in its own process group so a signal reaches everything it started, with their output kept for a reader that follows by cursor.
 */
import { spawn } from "node:child_process";
import type { ChildProcessByStdio } from "node:child_process";
import { accessSync, constants } from "node:fs";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { providerError } from "providers-contract/errors.ts";
import { RETAINED_OUTPUT_BYTES } from "providers-contract/process-constants.ts";
import type { SignalName } from "providers-contract/process-constants.ts";
import type { ProcessExit, ReadResult } from "providers-contract/operations.ts";
import type { RequestOf } from "providers-contract/provider.ts";
import type { OsSandbox } from "./os-sandbox.ts";

const SHELL = "bash";
/** Where a program is looked for when the environment it is started with names no `PATH`, as the C library does. */
const DEFAULT_PATH = "/usr/bin:/bin";
/** The status a process that could not be started reports, as a shell does for a program it cannot run. */
const NOT_RUNNABLE_STATUS = 127;

/** Signals whose purpose is ending a process group, re-sent once the leader exits in case a child was forked mid-signal. */
const TERMINATING_SIGNALS = new Set<SignalName>([
  "SIGHUP",
  "SIGINT",
  "SIGQUIT",
  "SIGKILL",
  "SIGTERM",
]);

/** One output channel of a process, or the received bytes of a connection: the bytes from `base` on that its reader has not yet acknowledged, up to the retention limit. */
export class Channel {
  /** The offset, counted from the start of the process's output, of the first byte kept. */
  private base = 0;

  private chunks: Buffer[] = [];

  private kept = 0;

  /** The count of bytes the process has written. */
  get total(): number {
    return this.base + this.kept;
  }

  append(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.kept += chunk.length;
    if (this.kept > RETAINED_OUTPUT_BYTES)
      this.forget(this.base + this.kept - RETAINED_OUTPUT_BYTES);
  }

  /** Forgets the bytes before `offset`, which is not past the end. */
  private forget(offset: number): void {
    let remove = offset - this.base;
    while (remove > 0) {
      const [first] = this.chunks;
      if (first === undefined) break;
      if (first.length <= remove) {
        this.chunks.shift();
        remove -= first.length;
        this.kept -= first.length;
        this.base += first.length;
      } else {
        this.chunks[0] = first.subarray(remove);
        this.kept -= remove;
        this.base += remove;
        remove = 0;
      }
    }
  }

  /** At most `max` bytes from `cursor`; `dropped` is how many bytes before the first one returned were lost to the retention limit, and `next` is the cursor after them. */
  take(
    cursor: number,
    max: number,
  ): { bytes: Uint8Array<ArrayBuffer>; dropped: number; next: number } {
    if (cursor > this.total) throw providerError("EINVAL", "read");
    this.forget(Math.min(cursor, this.total));
    const from = Math.max(cursor, this.base);
    const joined = Buffer.concat(this.chunks).subarray(0, max);

    return { bytes: Uint8Array.from(joined), dropped: from - cursor, next: from + joined.length };
  }
}

/** A process the table started. */
interface Entry {
  readonly child: ChildProcessByStdio<Writable, Readable, Readable>;
  readonly stdout: Channel;
  readonly stderr: Channel;
  exit: ProcessExit | null;
  leaderExited: boolean;
  inputOpen: boolean;
}

/** Whether `file` names a program that can run: a path that is executable, or a name found on `PATH`. */
export function resolvesExecutable(
  file: string,
  environment: Readonly<Record<string, string>>,
): boolean {
  const candidates = file.includes("/")
    ? [file]
    : (environment["PATH"] ?? DEFAULT_PATH)
        .split(path.delimiter)
        .filter((directory) => directory !== "")
        .map((directory) => path.join(directory, file));

  return candidates.some((candidate) => {
    try {
      accessSync(candidate, constants.X_OK);

      return true;
    } catch {
      return false;
    }
  });
}

/** What the table needs of the rest of the provider. */
export interface ProcessTableOptions {
  /** Throws when a program may not start in this directory. */
  checkCwd: (cwd: string) => void;
  /** The most processes, running or finished and unreleased, the table holds. */
  maxProcesses: number;
  /** Optional OS-level confinement wrapper applied around spawned processes. */
  osSandbox?: OsSandbox;
}

/** The background operations of `exec`, and the means to end every process. */
export interface ProcessTable {
  start: (request: Readonly<RequestOf<"exec", "start">>) => { id: string };
  read: (request: Readonly<RequestOf<"exec", "read">>) => ReadResult;
  write: (request: Readonly<RequestOf<"exec", "write">>) => undefined;
  signal: (request: Readonly<RequestOf<"exec", "signal">>) => undefined;
  release: (request: Readonly<RequestOf<"exec", "release">>) => undefined;
  /** Kills every process that still runs and forgets them all. */
  endAll: () => void;
}

/** A new, empty table. */
export function createProcessTable(options: Readonly<ProcessTableOptions>): ProcessTable {
  const entries = new Map<string, Entry>();
  const groupSignals = new WeakMap<Entry, SignalName>();
  let counter = 0;
  const entryOf = (id: string, syscall: string): Entry => {
    const entry = entries.get(id);
    if (entry === undefined) throw providerError("ESRCH", syscall);

    return entry;
  };
  /** Sends `signal` to the process's group, and to the process itself should it not lead one. */
  const send = (entry: Readonly<Entry>, signal: SignalName): void => {
    const { pid } = entry.child;
    if (pid === undefined) return;
    if (TERMINATING_SIGNALS.has(signal) && !entry.leaderExited) groupSignals.set(entry, signal);
    try {
      process.kill(-pid, signal);
    } catch {
      try {
        entry.child.kill(signal);
      } catch {
        // The process has already gone: there is nothing left to signal.
      }
    }
  };

  return {
    start: (request) => {
      options.checkCwd(request.cwd);
      if (entries.size >= options.maxProcesses) throw providerError("EAGAIN", "spawn");
      const [file, args] =
        request.command.kind === "shell"
          ? ([SHELL, ["-c", request.command.line]] as const)
          : ([request.command.file, request.command.args] as const);
      if (!resolvesExecutable(file, request.env))
        throw providerError("ENOENT", "spawn", { path: file });
      const wrapped = options.osSandbox?.wrapCommand(file, args) ?? { file, args };
      const child = spawn(wrapped.file, [...wrapped.args], {
        cwd: request.cwd,
        env: request.env,
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      const entry: Entry = {
        child,
        stdout: new Channel(),
        stderr: new Channel(),
        exit: null,
        leaderExited: false,
        inputOpen: true,
      };
      child.stdout.on("data", (chunk: Buffer) => {
        entry.stdout.append(chunk);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        entry.stderr.append(chunk);
      });
      child.stdin.on("error", () => {
        entry.inputOpen = false;
      });
      child.on("error", (error) => {
        entry.stderr.append(Buffer.from(`${error.message}\n`));
        entry.exit ??= { status: NOT_RUNNABLE_STATUS, signal: null };
      });
      child.on("exit", () => {
        entry.leaderExited = true;
        const signal = groupSignals.get(entry);
        if (signal === undefined || child.pid === undefined) return;
        try {
          process.kill(-child.pid, signal);
        } catch {
          // Every process in the group has already gone.
        }
      });
      child.on("close", (status, signal) => {
        entry.exit ??= { status, signal };
        entry.inputOpen = false;
      });
      if (request.stdin !== undefined) child.stdin.write(request.stdin);
      if (request.endStdin) {
        child.stdin.end();
        entry.inputOpen = false;
      }
      counter += 1;
      const id = `p${String(counter)}`;
      entries.set(id, entry);

      return { id };
    },
    read: (request) => {
      const entry = entryOf(request.id, "read");
      const max = request.maxBytes ?? Number.MAX_SAFE_INTEGER;
      const out = entry.stdout.take(request.cursor.stdout, max);
      const err = entry.stderr.take(request.cursor.stderr, max);

      return {
        stdout: out.bytes,
        stderr: err.bytes,
        cursor: { stdout: out.next, stderr: err.next },
        dropped: { stdout: out.dropped, stderr: err.dropped },
        exit: entry.exit,
        end: out.next === entry.stdout.total && err.next === entry.stderr.total,
      };
    },
    write: (request) => {
      const entry = entryOf(request.id, "write");
      if (!entry.inputOpen) throw providerError("EPIPE", "write");
      entry.child.stdin.write(request.data);
      if (request.end) {
        entry.child.stdin.end();
        entry.inputOpen = false;
      }

      return undefined;
    },
    signal: (request) => {
      const entry = entryOf(request.id, "kill");
      if (entry.exit === null) send(entry, request.signal);

      return undefined;
    },
    release: (request) => {
      const entry = entryOf(request.id, "release");
      if (entry.exit === null) throw providerError("EBUSY", "release");
      entries.delete(request.id);

      return undefined;
    },
    endAll: () => {
      for (const entry of entries.values()) if (entry.exit === null) send(entry, "SIGKILL");
      entries.clear();
    },
  };
}
