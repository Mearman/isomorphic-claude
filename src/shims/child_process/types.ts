/**
 * The shapes the programs of the `child_process` shim share: what a program is given and what it returns.
 */

/** The environment of a program: variable names to values. */
export type Environment = Record<string, string | undefined>;

/** What a program runs against: its arguments, working directory and environment, the two output channels, its standard input as text and a resolver for paths against the working directory. */
export interface ProgramContext {
  args: readonly string[];
  cwd: string;
  env: Environment;
  out: (text: string) => void;
  err: (text: string) => void;
  stdinText: () => string;
  abs: (target: string) => string;
}

/** A program implemented in JavaScript over the in-memory file system: it returns its exit status. */
export type Program = (context: ProgramContext) => number;
