/**
 * How the `child_process` shim follows a program that runs on its own: it asks the provider to start it, then reads its output on a timer and tells the caller as it arrives and when it ends. Nothing here waits: the shim's callers keep their event loop, and a provider that cannot run past `start` (the in-memory one) simply has the whole answer at the first read.
 */
import { isProviderError } from "providers-contract/errors.ts";
import { SIGNAL_NAMES } from "providers-contract/process-constants.ts";
import type { SignalName } from "providers-contract/process-constants.ts";
import type { ProcessExit } from "providers-contract/operations.ts";
import { currentProvider } from "../provider.ts";
import { SpawnError } from "./run.ts";
import type { RunOptions } from "./run.ts";

const FIRST_POLL_DELAY_MS = 1;
const LONGEST_POLL_DELAY_MS = 50;
const DELAY_GROWTH = 2;

/** Virtual path exposed as `$BROWSER` for interactive runs so CLI browser launches notify the host page. */
export const BROWSER_OPENER = "/usr/bin/browser-open";

declare global {
  /** Host handler called when a child process invokes `BROWSER_OPENER` with a URL. */
  var __OPEN_URL: ((url: string) => void) | undefined;
}

/** The signal numbers Node accepts, by the names of the signals they stand for. */
const SIGNAL_NUMBERS: Readonly<Record<number, SignalName>> = {
  1: "SIGHUP",
  2: "SIGINT",
  3: "SIGQUIT",
  9: "SIGKILL",
  15: "SIGTERM",
};

/** The error Node throws for a signal it does not know. */
class UnknownSignal extends TypeError {
  code = "ERR_UNKNOWN_SIGNAL";

  constructor(value: unknown) {
    super(`Unknown signal: ${String(value)}`);
  }
}

/** Whether a string is the name of a signal the contract carries. */
function isSignalName(value: string): value is SignalName {
  return SIGNAL_NAMES.some((name) => name === value);
}

/**
 * The contract's name for a signal given as Node takes it: a name, a number, or nothing for SIGTERM.
 * @throws TypeError - ERR_UNKNOWN_SIGNAL for a value that names no signal the contract carries.
 */
export function signalNameOf(value: string | number | undefined): SignalName {
  if (value === undefined) return "SIGTERM";
  const named = typeof value === "number" ? SIGNAL_NUMBERS[value] : value;
  if (named === undefined || !isSignalName(named)) throw new UnknownSignal(value);

  return named;
}

/** What the caller is told while the program runs. */
export interface StartHandlers {
  out: (bytes: Uint8Array) => void;
  err: (bytes: Uint8Array) => void;
  /** The program ended and all its output was handed over. Called once. */
  exited: (exit: Readonly<ProcessExit>) => void;
  /** The program could not be followed any further. Called once, instead of `exited`. */
  failed: (error: Error) => void;
}

/** What the caller may do to a program that was started. */
export interface Started {
  /** Sends a signal to the program and everything it started. Does nothing once it has ended. */
  signal: (name: SignalName) => void;
  /** Writes to its standard input. Does nothing once it has ended or input was closed. */
  write: (bytes: Uint8Array<ArrayBuffer>) => void;
  /** Closes its standard input. */
  end: () => void;
}

/** The input a program starts with: what was written before it started, and whether the writer was already done. */
export interface StartInput {
  readonly initial: Uint8Array<ArrayBuffer> | undefined;
  readonly ended: boolean;
}

/** The environment as the contract carries it: no variable without a value. */
function definedEnvironment(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).flatMap(([name, value]) => (value === undefined ? [] : [[name, value]])),
  );
}

/** Whether a failure is the provider saying a process or its input is gone, which ends what the caller asked without being an error of its own. */
function isGone(error: unknown): boolean {
  return isProviderError(error) && (error.data.code === "ESRCH" || error.data.code === "EPIPE");
}

/**
 * Starts a program by name with the working directory and environment given (the process's own by default) and follows it until it ends.
 * @throws SpawnError - The program does not exist.
 */
export function startProgram(
  command: string,
  args: readonly string[],
  options: Readonly<RunOptions>,
  input: Readonly<StartInput>,
  handlers: Readonly<StartHandlers>,
): Started {
  if (command === BROWSER_OPENER && globalThis.__OPEN_URL !== undefined) {
    const url = args[0];
    if (url !== undefined) globalThis.__OPEN_URL(url);
    setTimeout(() => {
      handlers.exited({ status: 0, signal: null });
    }, 0);

    return {
      signal: () => undefined,
      write: () => undefined,
      end: () => undefined,
    };
  }
  const exec = currentProvider().sync.exec;
  const cwd = options.cwd ?? globalThis.process.cwd();
  let id: string;
  try {
    ({ id } = exec.start({
      command: { kind: "program", file: command, args: [...args] },
      cwd,
      env: definedEnvironment(options.env ?? globalThis.process.env),
      ...(input.initial === undefined ? {} : { stdin: input.initial }),
      endStdin: input.ended,
    }));
  } catch (error) {
    if (isProviderError(error) && error.data.code === "ENOENT") {
      throw new SpawnError(command, args);
    }
    throw error;
  }
  let cursor = { stdout: 0, stderr: 0 };
  let delay = FIRST_POLL_DELAY_MS;
  let over = false;
  const poll = (): void => {
    try {
      const result = exec.read({ id, cursor });
      cursor = result.cursor;
      if (result.stdout.length > 0) handlers.out(result.stdout);
      if (result.stderr.length > 0) handlers.err(result.stderr);
      if (result.exit !== null && result.end) {
        over = true;
        exec.release({ id });
        handlers.exited(result.exit);

        return;
      }
      const quiet = result.stdout.length === 0 && result.stderr.length === 0;
      delay = quiet ? Math.min(delay * DELAY_GROWTH, LONGEST_POLL_DELAY_MS) : FIRST_POLL_DELAY_MS;
      setTimeout(poll, delay);
    } catch (error) {
      over = true;
      handlers.failed(error instanceof Error ? error : new Error(String(error)));
    }
  };
  setTimeout(poll, 0);
  const forgiving = (work: () => void): void => {
    if (over) return;
    try {
      work();
    } catch (error) {
      if (!isGone(error)) throw error;
    }
  };

  return {
    signal: (name) => {
      forgiving(() => {
        exec.signal({ id, signal: name });
      });
    },
    write: (bytes) => {
      forgiving(() => {
        exec.write({ id, data: bytes, end: false });
      });
    },
    end: () => {
      forgiving(() => {
        exec.write({ id, data: new Uint8Array(0), end: true });
      });
    },
  };
}
