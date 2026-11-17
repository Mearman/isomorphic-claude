/**
 * How the `child_process` shim runs a program: through the `exec` capability of the provider the shims run against (`../provider.ts`). The shim keeps the Node side (`spawn`, `exec`, their events and streams); what a program is, and where it runs, is the provider's.
 */
import path from "path-browserify";
import { isProviderError } from "providers-contract/errors.ts";
import { currentProvider } from "../provider.ts";

const ENOENT_ERRNO = 2;
/** The status reported for a program the provider ended with a signal and no exit status. */
const SIGNALLED_STATUS = 1;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** The environment of a program: variable names to values. */
export type Environment = Record<string, string | undefined>;

/** The error of a spawn whose program does not exist, with the fields Node puts on it. */
export class SpawnError extends Error {
  code = "ENOENT";

  errno = -ENOENT_ERRNO;

  syscall: string;

  path: string;

  spawnargs: readonly string[];

  constructor(command: string, args: readonly string[]) {
    super(`spawn ${command} ENOENT`);
    this.syscall = `spawn ${command}`;
    this.path = command;
    this.spawnargs = args;
  }
}

/** The options of a program run that matter to it: its environment and working directory. */
export interface RunOptions {
  env?: Environment | undefined;
  cwd?: string | undefined;
}

/** Where a run's output goes and where its input comes from. */
export interface RunIo {
  out: (text: string) => void;
  err: (text: string) => void;
  stdinText: () => string;
}

/** The environment as the contract carries it: no variable without a value. */
function definedEnvironment(env: Readonly<Environment>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).flatMap(([name, value]) => (value === undefined ? [] : [[name, value]])),
  );
}

/**
 * Runs a program by name to completion and returns its exit status. The provider runs it in the working directory and environment given (the process's own by default), with the standard input the caller holds, and its output is handed to `io` when it ends.
 * @throws SpawnError - The program does not exist.
 */
export function runProgram(
  command: string,
  args: readonly string[],
  options: Readonly<RunOptions>,
  io: Readonly<RunIo>,
): number {
  const cwd = path.resolve(options.cwd ?? globalThis.process.cwd());
  const stdin = io.stdinText();
  try {
    const result = currentProvider().sync.exec.run({
      command: { kind: "program", file: command, args: [...args] },
      cwd,
      env: definedEnvironment(options.env ?? globalThis.process.env),
      ...(stdin === "" ? {} : { stdin: encoder.encode(stdin) }),
      stdout: { kind: "capture" },
      stderr: { kind: "capture" },
    });
    if (result.stdout.length > 0) io.out(decoder.decode(result.stdout));
    if (result.stderr.length > 0) io.err(decoder.decode(result.stderr));

    return result.status ?? SIGNALLED_STATUS;
  } catch (error) {
    if (isProviderError(error) && error.data.code === "ENOENT") {
      throw new SpawnError(command, args);
    }
    throw error;
  }
}
