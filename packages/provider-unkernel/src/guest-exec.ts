/**
 * `providers-contract` `AsyncCapability<"exec">` running programs and interactive background pipes inside an Unkernel Linux 7.x Dedicated Worker VM.
 */
import { isProviderError, providerError } from "providers-contract/errors.ts";
import type { ProcessExit, Sink } from "providers-contract/operations.ts";
import { resolveFrom } from "providers-contract/paths.ts";
import { RETAINED_OUTPUT_BYTES, type SignalName } from "providers-contract/process-constants.ts";
import type { AsyncCapability } from "providers-contract/provider.ts";
import type { KernelHandle, Subprocess } from "unkernel/web";

const GUEST_SHELL = "/bin/sh";
const DEFAULT_GUEST_PATH = "/usr/local/bin:/usr/bin:/bin:/sbin:/usr/sbin";
const DEFAULT_MAX_PROCESSES = 64;
const SIGNAL_EXIT_FALLBACK = 128;

const SIGNAL_HUP = 1;
const SIGNAL_INT = 2;
const SIGNAL_QUIT = 3;
const SIGNAL_KILL = 9;
const SIGNAL_USR1 = 10;
const SIGNAL_USR2 = 12;
const SIGNAL_TERM = 15;
const SIGNAL_CONT = 18;
const SIGNAL_STOP = 19;

const LINUX_SIGNAL_BY_NUMBER = new Map<number, SignalName>([
  [SIGNAL_HUP, "SIGHUP"],
  [SIGNAL_INT, "SIGINT"],
  [SIGNAL_QUIT, "SIGQUIT"],
  [SIGNAL_KILL, "SIGKILL"],
  [SIGNAL_USR1, "SIGUSR1"],
  [SIGNAL_USR2, "SIGUSR2"],
  [SIGNAL_TERM, "SIGTERM"],
  [SIGNAL_CONT, "SIGCONT"],
  [SIGNAL_STOP, "SIGSTOP"],
]);

function signalNameFromNumber(num: number | null): SignalName | null {
  if (num === null) return null;

  return LINUX_SIGNAL_BY_NUMBER.get(num) ?? "SIGTERM";
}

function unkernelKillArg(sig: SignalName): string {
  return sig.startsWith("SIG") ? sig.slice("SIG".length) : sig;
}

class OutputChannel {
  private base = 0;

  private chunks: Uint8Array<ArrayBuffer>[] = [];

  private kept = 0;

  get total(): number {
    return this.base + this.kept;
  }

  append(chunk: Readonly<Uint8Array>): void {
    if (chunk.byteLength === 0) return;
    const copy = new Uint8Array(chunk.byteLength);
    copy.set(chunk);
    this.chunks.push(copy);
    this.kept += copy.byteLength;
    if (this.kept > RETAINED_OUTPUT_BYTES) {
      this.forget(this.base + this.kept - RETAINED_OUTPUT_BYTES);
    }
  }

  private forget(offset: number): void {
    let remove = offset - this.base;
    while (remove > 0) {
      const first = this.chunks[0];
      if (first === undefined) break;
      if (first.byteLength <= remove) {
        this.chunks.shift();
        remove -= first.byteLength;
        this.kept -= first.byteLength;
        this.base += first.byteLength;
      } else {
        const sliced = new Uint8Array(first.byteLength - remove);
        sliced.set(first.subarray(remove));
        this.chunks[0] = sliced;
        this.kept -= remove;
        this.base += remove;
        remove = 0;
      }
    }
  }

  take(
    cursor: number,
    max: number,
  ): { readonly bytes: Uint8Array<ArrayBuffer>; readonly dropped: number; readonly next: number } {
    if (cursor < 0 || cursor > this.total) throw providerError("EINVAL", "read");
    this.forget(Math.min(cursor, this.total));
    const from = Math.max(cursor, this.base);
    const totalAvailable = this.kept;
    const takeLen = Math.min(max, totalAvailable);
    const out = new Uint8Array(takeLen);
    let offset = 0;
    for (const chunk of this.chunks) {
      if (offset >= takeLen) break;
      const needed = Math.min(chunk.byteLength, takeLen - offset);
      out.set(chunk.subarray(0, needed), offset);
      offset += needed;
    }

    return { bytes: out, dropped: from - cursor, next: from + takeLen };
  }
}

interface ProcessEntry {
  readonly proc: Subprocess;
  readonly writer: WritableStreamDefaultWriter<Uint8Array | string>;
  readonly stdout: OutputChannel;
  readonly stderr: OutputChannel;
  exit: ProcessExit | null;
  stdoutClosed: boolean;
  stderrClosed: boolean;
  inputOpen: boolean;
}

/** Contract `exec` handle backed by Unkernel `exec()` / `spawn()` plus process cleanup. */
export interface GuestExec {
  readonly exec: AsyncCapability<"exec">;
  readonly endAll: () => Promise<void>;
}

async function resolveExecutableInGuest(
  fs: Readonly<AsyncCapability<"fs">>,
  file: string,
  env: Readonly<Record<string, string>>,
): Promise<boolean> {
  if (file === "") return false;
  if (file.includes("/")) {
    try {
      const st = await fs.stat({ path: resolveFrom("/", file), follow: true });

      return st.type === "file";
    } catch {
      return false;
    }
  }
  const pathEnv = env["PATH"] ?? DEFAULT_GUEST_PATH;
  const dirs = pathEnv.split(":").filter((d) => d !== "");
  const checks = await Promise.all(
    dirs.map(async (dir) => {
      try {
        const candidate = `${resolveFrom("/", dir)}/${file}`;
        const st = await fs.stat({ path: candidate, follow: true });

        return st.type === "file";
      } catch {
        return false;
      }
    }),
  );

  return checks.some(Boolean);
}

async function verifyWorkingDirectory(
  fs: Readonly<AsyncCapability<"fs">>,
  cwd: string,
): Promise<string> {
  const normalized = resolveFrom("/", cwd);
  const st = await fs.stat({ path: normalized, follow: true });
  if (st.type !== "directory") throw providerError("ENOTDIR", "spawn", { path: normalized });

  return normalized;
}

async function deliverOutput(
  sink: Readonly<Sink>,
  bytes: Readonly<Uint8Array>,
  fs: Readonly<AsyncCapability<"fs">>,
): Promise<Uint8Array<ArrayBuffer>> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  if (sink.kind === "capture") return copy;
  if (sink.kind === "file") {
    await fs.writeFile({
      path: resolveFrom("/", sink.path),
      data: copy,
      flag: sink.append ? "a" : "w",
    });
  }

  return new Uint8Array(0);
}

async function drainReadableInto(
  stream: Readonly<ReadableStream<Uint8Array>>,
  channel: OutputChannel,
  onDone: () => void,
): Promise<void> {
  const reader = stream.getReader();
  try {
    const step = async (): Promise<void> => {
      const next = await reader.read();
      if (next.done) return;
      channel.append(next.value);
      await step();
    };
    await step();
  } catch {
    // Process closed or cancelled
  } finally {
    onDone();
    reader.releaseLock();
  }
}

/** Creates an `AsyncCapability<"exec">` running commands inside the Unkernel guest. */
export function createGuestExec(
  kernel: Readonly<KernelHandle>,
  fs: Readonly<AsyncCapability<"fs">>,
  maxProcesses: number = DEFAULT_MAX_PROCESSES,
): GuestExec {
  const entries = new Map<string, ProcessEntry>();
  let counter = 0;

  const entryOf = (id: string, syscall: string): ProcessEntry => {
    const entry = entries.get(id);
    if (entry === undefined) throw providerError("ESRCH", syscall);

    return entry;
  };

  const exec: AsyncCapability<"exec"> = {
    run: async (request) => {
      const cwd = await verifyWorkingDirectory(fs, request.cwd);
      const [file, args] =
        request.command.kind === "shell"
          ? ([GUEST_SHELL, ["-c", request.command.line]] as const)
          : ([request.command.file, request.command.args] as const);
      if (!(await resolveExecutableInGuest(fs, file, request.env))) {
        throw providerError("ENOENT", "spawn", { path: file });
      }
      const res = await kernel.exec(file, [...args], {
        cwd,
        env: { ...request.env },
        encoding: "buffer",
        ...(request.stdin === undefined ? {} : { input: new Uint8Array(request.stdin) }),
      });

      return {
        status: res.exitCode,
        signal: signalNameFromNumber(res.signal),
        stdout: await deliverOutput(request.stdout, res.stdout, fs),
        stderr: await deliverOutput(request.stderr, res.stderr, fs),
      };
    },

    start: async (request) => {
      const cwd = await verifyWorkingDirectory(fs, request.cwd);
      if (entries.size >= maxProcesses) throw providerError("EAGAIN", "spawn");
      const [file, args] =
        request.command.kind === "shell"
          ? ([GUEST_SHELL, ["-c", request.command.line]] as const)
          : ([request.command.file, request.command.args] as const);
      if (!(await resolveExecutableInGuest(fs, file, request.env))) {
        throw providerError("ENOENT", "spawn", { path: file });
      }

      const proc = await kernel.spawn(file, [...args], {
        pty: false,
        cwd,
        env: { ...request.env },
      });
      const writer = proc.stdin.getWriter();
      const entry: ProcessEntry = {
        proc,
        writer,
        stdout: new OutputChannel(),
        stderr: new OutputChannel(),
        exit: null,
        stdoutClosed: false,
        stderrClosed: false,
        inputOpen: true,
      };

      void drainReadableInto(proc.stdout, entry.stdout, () => {
        entry.stdoutClosed = true;
      });
      void drainReadableInto(proc.stderr, entry.stderr, () => {
        entry.stderrClosed = true;
      });
      void proc.ended.then(
        (ended) => {
          if (ended.type === "exit") {
            entry.exit = { status: ended.code, signal: null };
          } else if (ended.type === "signal") {
            entry.exit = { status: null, signal: signalNameFromNumber(ended.signal) };
          } else {
            entry.exit = { status: SIGNAL_EXIT_FALLBACK, signal: null };
          }
          entry.inputOpen = false;
        },
        () => {
          entry.exit ??= { status: SIGNAL_EXIT_FALLBACK, signal: null };
          entry.inputOpen = false;
        },
      );

      if (request.endStdin) {
        entry.inputOpen = false;
      }
      if (request.stdin !== undefined) {
        await writer.write(new Uint8Array(request.stdin));
      }
      if (request.endStdin) {
        await writer.close().catch(() => undefined);
      }

      counter += 1;
      const id = `up${String(counter)}`;
      entries.set(id, entry);

      return { id };
    },

    read: async (request) => {
      await Promise.resolve();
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
        end:
          entry.stdoutClosed &&
          entry.stderrClosed &&
          out.next === entry.stdout.total &&
          err.next === entry.stderr.total,
      };
    },

    write: async (request) => {
      const entry = entryOf(request.id, "write");
      if (!entry.inputOpen || entry.exit !== null) throw providerError("EPIPE", "write");
      try {
        await entry.writer.write(new Uint8Array(request.data));
        if (request.end) {
          await entry.writer.close();
          entry.inputOpen = false;
        }
      } catch (error) {
        if (isProviderError(error)) throw error;
        entry.inputOpen = false;
        throw providerError("EPIPE", "write");
      }

      return undefined;
    },

    signal: async (request) => {
      await Promise.resolve();
      const entry = entryOf(request.id, "kill");
      if (entry.exit === null) {
        entry.proc.kill(unkernelKillArg(request.signal));
      }

      return undefined;
    },

    release: async (request) => {
      await Promise.resolve();
      const entry = entryOf(request.id, "release");
      if (entry.exit === null) throw providerError("EBUSY", "release");
      entries.delete(request.id);

      return undefined;
    },
  };

  return {
    exec,
    endAll: async () => {
      await Promise.all(
        [...entries.values()].map(async (entry) => {
          if (entry.exit === null) entry.proc.kill("KILL");
          await entry.proc.close().catch(() => undefined);
        }),
      );
      entries.clear();
    },
  };
}
