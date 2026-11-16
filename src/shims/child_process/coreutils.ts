/**
 * The programs of the `child_process` shim other than the shell: ripgrep (also as `grep`), the coreutils the CLI calls, and stubs for git, ps and tmux that report "not available" the way the real ones would on a machine without them.
 */
import * as fs from "../fs.ts";
import { rg } from "./ripgrep.ts";
import type { Program, ProgramContext } from "./types.ts";

const SHELL_ERROR_STATUS = 1;
const LS_ERROR_STATUS = 2;
const GIT_NOT_A_REPOSITORY_STATUS = 128;
const PS_START_AGE_MS = 5000;
const DEFAULT_HEAD_LINES = 10;

/** The arguments that are not options, in order. */
const operands = (args: readonly string[]): string[] =>
  args.filter((argument) => !argument.startsWith("-"));

/** The text of a file or, with no file, of standard input. */
function textOf(context: ProgramContext, file: string | undefined): string {
  return file === undefined ? context.stdinText() : fs.readFileSync(context.abs(file), "utf8");
}

const echo: Program = (context) => {
  const [first, ...rest] = context.args;
  const newline = first !== "-n";
  context.out(`${(newline ? context.args : rest).join(" ")}${newline ? "\n" : ""}`);

  return 0;
};

const printf: Program = (context) => {
  const [format, ...values] = context.args;
  if (format === undefined) throw new Error("printf: missing format operand");
  let next = 0;
  context.out(
    format
      .replace(/%[sd]/g, () => values[next++] ?? "")
      .replace(/\\n/g, "\n")
      .replace(/\\t/g, "\t"),
  );

  return 0;
};

const pwd: Program = (context) => {
  context.out(`${context.cwd}\n`);

  return 0;
};

const cat: Program = (context) => {
  if (context.args.length === 0) {
    context.out(context.stdinText());

    return 0;
  }
  for (const file of context.args) {
    try {
      context.out(fs.readFileSync(context.abs(file), "utf8"));
    } catch {
      context.err(`cat: ${file}: No such file or directory\n`);

      return SHELL_ERROR_STATUS;
    }
  }

  return 0;
};

const ls: Program = (context) => {
  const targets = operands(context.args);
  for (const target of targets.length > 0 ? targets : ["."]) {
    try {
      const names = fs.statSync(context.abs(target)).isDirectory()
        ? fs.readdirSync(context.abs(target))
        : [target];
      context.out(`${names.join("\n")}\n`);
    } catch {
      context.err(`ls: cannot access '${target}': No such file or directory\n`);

      return LS_ERROR_STATUS;
    }
  }

  return 0;
};

/** Reports a failed file operation of a program as `name: message` and returns the failure status. */
function failed(context: ProgramContext, name: string, error: unknown): number {
  context.err(`${name}: ${error instanceof Error ? error.message : String(error)}\n`);

  return SHELL_ERROR_STATUS;
}

const mkdir: Program = (context) => {
  const recursive = context.args.includes("-p");
  for (const directory of operands(context.args)) {
    try {
      fs.mkdirSync(context.abs(directory), { recursive });
    } catch (error) {
      return failed(context, "mkdir", error);
    }
  }

  return 0;
};

const rm: Program = (context) => {
  const recursive = context.args.some((argument) => /^-[a-z]*r/.test(argument));
  const force = context.args.some((argument) => /^-[a-z]*f/.test(argument));
  for (const target of operands(context.args)) {
    try {
      fs.rmSync(context.abs(target), { recursive, force });
    } catch (error) {
      return failed(context, "rm", error);
    }
  }

  return 0;
};

const touch: Program = (context) => {
  for (const target of context.args) {
    if (!fs.existsSync(context.abs(target))) fs.writeFileSync(context.abs(target), "");
  }

  return 0;
};

const head: Program = (context) => {
  const lines = context.args[0] === "-n" ? Number(context.args[1]) : DEFAULT_HEAD_LINES;
  const [file] = context.args.filter(
    (argument) => !argument.startsWith("-") && argument !== String(lines),
  );
  context.out(`${textOf(context, file).split("\n").slice(0, lines).join("\n")}\n`);

  return 0;
};

const wc: Program = (context) => {
  const [file] = operands(context.args);
  const text = textOf(context, file);
  const lines = text.split("\n").length - 1;
  context.out(
    context.args.includes("-l")
      ? `${String(lines)}\n`
      : `${String(lines)} ${String(text.split(/\s+/).filter(Boolean).length)} ${String(text.length)}\n`,
  );

  return 0;
};

const env: Program = (context) => {
  for (const [name, value] of Object.entries(context.env))
    context.out(`${name}=${String(value)}\n`);

  return 0;
};

const git: Program = (context) => {
  if (context.args.includes("--version")) {
    context.out("git version 2.45.0 (shim)\n");

    return 0;
  }
  if (context.args.includes("ls-files")) return SHELL_ERROR_STATUS;
  context.err("fatal: not a git repository (or any of the parent directories): .git\n");

  return GIT_NOT_A_REPOSITORY_STATUS;
};

const ps: Program = (context) => {
  if (!context.args.includes("lstart=")) return SHELL_ERROR_STATUS;
  context.out(
    `${new Date(Date.now() - PS_START_AGE_MS).toString().replace(/^(\w+) (\w+) (\d+) (\d+) ([\d:]+).*$/, "$1 $2 $3 $5 $4")}\n`,
  );

  return 0;
};

const tmux: Program = (context) => {
  context.err("no server running on /tmp/tmux-1000/default\n");

  return SHELL_ERROR_STATUS;
};

/** The programs a spawn can run by name, besides the shell itself. */
export const programs = new Map<string, Program>([
  ["rg", rg],
  ["grep", rg],
  ["true", () => 0],
  ["false", () => SHELL_ERROR_STATUS],
  [":", () => 0],
  ["echo", echo],
  ["printf", printf],
  ["pwd", pwd],
  ["cat", cat],
  ["ls", ls],
  ["mkdir", mkdir],
  ["rm", rm],
  ["touch", touch],
  ["head", head],
  ["wc", wc],
  ["env", env],
  ["git", git],
  ["ps", ps],
  ["tmux", tmux],
]);
