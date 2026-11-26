/**
 * The shell of the `child_process` shim, run for `bash`, `sh` and the like and by `exec`, `execSync` and friends. The language lives in `shell/`: a parser, an expander and an interpreter over the in-memory file system. This module runs a program by name: a shell with its arguments, a script file, or one of the JavaScript programs of `coreutils.ts`.
 */
import path from "path-browserify";
import * as fs from "./fs-port.ts";
import { programs } from "./coreutils.ts";
import { findOnPath } from "./path-lookup.ts";
import type { Environment } from "./types.ts";
import { SHELL_NAMES, Shell } from "./shell/interpreter.ts";
import type { ShellIo } from "./shell/interpreter.ts";

const ENOENT_ERRNO = 2;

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

/** Runs a program by name to completion and returns its exit status. A shell (`bash`, `sh`) runs its `-c` script, a script file or standard input, by its name wherever it is asked for; a path to a file in the in-memory file system runs as a script, and a path to nothing throws the spawn error Node raises for a missing executable; any other name runs the first file of that name in the directories of `PATH`, else the shim's program of that name, else throws that error. */
export function runProgram(
  command: string,
  args: readonly string[],
  options: RunOptions,
  io: Readonly<ShellIo>,
): number {
  const env = { ...(options.env ?? globalThis.process.env) };
  const cwd = path.resolve(options.cwd ?? globalThis.process.cwd());
  const base = command.split("/").pop() ?? "";
  if (SHELL_NAMES.has(base)) return new Shell(env, cwd, io).runShellArguments([...args]);
  if (command.includes("/") && !fs.existsSync(path.resolve(cwd, command))) {
    throw new SpawnError(command, args);
  }
  if (command.includes("/") && fs.statSync(path.resolve(cwd, command)).isFile()) {
    return new Shell(env, cwd, io).runFile(command, [...args]);
  }
  const found = command.includes("/") ? undefined : findOnPath(command, env["PATH"], cwd);
  if (found !== undefined) return new Shell(env, cwd, io).runFile(found, [...args]);
  const program = programs.get(base);
  if (!program) throw new SpawnError(command, args);

  return program({
    args,
    cwd,
    env,
    out: io.out,
    err: io.err,
    stdinText: io.stdinText,
    abs: (target) => path.resolve(target.startsWith("/") ? target : path.join(cwd, target)),
  });
}
