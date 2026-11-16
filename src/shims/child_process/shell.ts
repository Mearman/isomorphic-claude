/**
 * The mini shell of the `child_process` shim, run for `bash` and `sh` (`-c`, with login flags skipped) and by `execSync` and friends. It understands quoting, `$VAR`, `${VAR:-default}`, `$?`, `$(command)`, `;`, `&&`, `||`, leading `VAR=value` assignments, output and input redirection, and the builtins the CLI uses. Programs come from `coreutils.ts`.
 *
 * What it does not do, as in the reference it replaces: a `|` is dropped from the command line and the words around it run as one command, so there are no pipelines; `&` and heredocs are ignored; `$VAR` inside double quotes is not expanded to the variable (the marker the tokenizer leaves there is read as `$$`).
 */
import path from "path-browserify";
import * as fs from "../fs.ts";
import { programs } from "./coreutils.ts";
import type { Environment, ProgramContext } from "./types.ts";

const NOT_FOUND_STATUS = 127;
const ENOENT_ERRNO = 2;
const THREE_CHARACTERS = 3;
const FD_DUPLICATION_LENGTH = 4;
const FAILURE_STATUS = 1;
const NO_SUCH_PID = "1";
// Private-use markers the tokenizer leaves in a word for the expander: a variable reference, and the start and end of a command substitution.
const VARIABLE = "\u0001";
const SUBSTITUTION_START = "\u0002";
const SUBSTITUTION_END = "\u0003";
const SHELL_NAMES = new Set(["bash", "sh", "/bin/bash", "/bin/sh", "/usr/bin/bash"]);
const IGNORED_BUILTINS = new Set([
  "set",
  "shopt",
  "umask",
  "alias",
  "unalias",
  "trap",
  "hash",
  "declare",
  "typeset",
  "ulimit",
  "builtin",
  "complete",
  "bind",
]);
const TWO_CHARACTER_OPERATORS = new Set(["&&", "||", ">>", ">|", "<<", "&>", ">&", "2>"]);
const COMMAND_SEPARATORS = new Set([";", "&&", "||"]);

/** A word of the command line, or an operator. */
interface Token {
  kind: "word" | "operator";
  value: string;
}

/** Splits a command line into words and operators, resolving quotes and backslashes and leaving markers for variables and substitutions. */
export function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  let current = "";
  let hasWord = false;
  const flush = (): void => {
    if (hasWord) tokens.push({ kind: "word", value: current });
    current = "";
    hasWord = false;
  };
  while (index < source.length) {
    const char = source.charAt(index);
    if (char === " " || char === "\t") {
      flush();
      index++;
    } else if (char === "\n") {
      flush();
      tokens.push({ kind: "operator", value: ";" });
      index++;
    } else if (char === "#" && !hasWord) {
      while (index < source.length && source.charAt(index) !== "\n") index++;
    } else if (char === "'") {
      const end = source.indexOf("'", index + 1);
      current += source.slice(index + 1, end < 0 ? source.length : end);
      hasWord = true;
      index = end < 0 ? source.length : end + 1;
    } else if (char === '"') {
      index++;
      hasWord = true;
      while (index < source.length && source.charAt(index) !== '"') {
        if (source.charAt(index) === "\\" && /["\\$`\n]/.test(source.charAt(index + 1))) {
          current += source.charAt(index + 1);
          index += 2;
        } else {
          current += (source.charAt(index) === "$" ? VARIABLE : "") + source.charAt(index);
          index++;
        }
      }
      index++;
    } else if (char === "\\") {
      current += source.charAt(index + 1);
      hasWord = true;
      index += 2;
    } else if (char === "$" && source.charAt(index + 1) === "(") {
      let depth = 1;
      let end = index + 2;
      while (end < source.length && depth > 0) {
        if (source.charAt(end) === "(") depth++;
        else if (source.charAt(end) === ")") depth--;
        end++;
      }
      current += SUBSTITUTION_START + source.slice(index + 2, end - 1) + SUBSTITUTION_END;
      hasWord = true;
      index = end;
    } else if (char === "$") {
      current += VARIABLE;
      hasWord = true;
      index++;
    } else if ("&|;<>".includes(char)) {
      flush();
      const two = source.slice(index, index + 2);
      const three = source.slice(index, index + THREE_CHARACTERS);
      const operator = three === "&>>" ? three : TWO_CHARACTER_OPERATORS.has(two) ? two : char;
      tokens.push({ kind: "operator", value: operator });
      index += operator.length;
    } else if (/\d/.test(char) && /^[0-9]>/.test(source.slice(index, index + 2)) && !hasWord) {
      const next = source.charAt(index + 2);
      const operator = source.slice(
        index,
        next === "&"
          ? index + FD_DUPLICATION_LENGTH
          : next === ">"
            ? index + THREE_CHARACTERS
            : index + 2,
      );
      tokens.push({ kind: "operator", value: operator });
      index += operator.length;
    } else {
      current += char;
      hasWord = true;
      index++;
    }
  }
  flush();

  return tokens;
}

/** Where a shell's output, error output and standard input go. */
export interface ShellIo {
  out: (text: string) => void;
  err: (text: string) => void;
  stdinText: () => string;
}

/** A command of a list: its tokens and the separator that follows it. */
interface ListedCommand {
  words: Token[];
  separator: string;
}

/** The index of the script argument of `-c`: after the flags that follow it, which are skipped (`bash -l -c "..."` and `bash -c -- "..."`). */
function scriptIndex(args: readonly string[], flagIndex: number): number {
  let index = flagIndex + 1;
  while (index < args.length - 1 && (args[index] ?? "").startsWith("-")) index++;

  return index;
}

/** A shell: a working directory, an exported environment, shell variables and a command runner. A `child` shares its parent's variables and takes a copy of everything else. */
export class Shell {
  env: Map<string, string>;

  cwd: string;

  io: ShellIo;

  vars = new Map<string, string>();

  last = 0;

  exited = false;

  exitCode = 0;

  constructor(env: Readonly<Environment>, cwd: string, io: Readonly<ShellIo>) {
    this.env = new Map(
      Object.entries(env).flatMap(([name, value]) => (value === undefined ? [] : [[name, value]])),
    );
    this.cwd = cwd;
    this.io = io;
  }

  /** The absolute form of a path against the shell's working directory. */
  abs(target: string): string {
    return path.resolve(target.startsWith("/") ? target : path.join(this.cwd, target));
  }

  /** A shell for a sourced file, a `bash -c` or a command substitution: a copy of this one's environment and directory, sharing its variables. */
  child(io: Readonly<ShellIo> = this.io): Shell {
    const copy = new Shell(Object.fromEntries(this.env), this.cwd, io);
    copy.vars = this.vars;

    return copy;
  }

  /** Resolves the markers of a word: command substitutions (run in a child, trailing newlines trimmed), then variables, `$?` and `$$`. */
  expand(word: string): string {
    return word
      .replace(
        new RegExp(`${SUBSTITUTION_START}([\\s\\S]*?)${SUBSTITUTION_END}`, "g"),
        (_match, script: string) => {
          let output = "";
          this.child({
            ...this.io,
            out: (text) => {
              output += text;
            },
          }).run(script);

          return output.replace(/\n+$/, "");
        },
      )
      .replace(
        new RegExp(
          `${VARIABLE}\\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\\}|${VARIABLE}([A-Za-z_][A-Za-z0-9_]*|\\?|\\$)`,
          "g",
        ),
        (
          _match,
          braced: string | undefined,
          fallback: string | undefined,
          bare: string | undefined,
        ) => {
          const name = braced ?? bare ?? "";
          if (name === "?") return String(this.last);
          if (name === "$") return NO_SUCH_PID;

          return this.vars.get(name) ?? this.env.get(name) ?? fallback ?? "";
        },
      )
      .replace(new RegExp(VARIABLE, "g"), "$");
  }

  /** Runs a script and returns the status of its last command, or the status given to `exit`. */
  run(source: string): number {
    const commands: ListedCommand[] = [];
    let words: Token[] = [];
    for (const token of tokenize(source)) {
      if (token.kind === "operator" && COMMAND_SEPARATORS.has(token.value)) {
        commands.push({ words, separator: token.value });
        words = [];
      } else words.push(token);
    }
    commands.push({ words, separator: ";" });
    let previous = ";";
    for (const command of commands) {
      const proceed =
        previous === ";" ||
        (previous === "&&" && this.last === 0) ||
        (previous === "||" && this.last !== 0);
      if (proceed && command.words.length > 0) this.simple(command.words);
      previous = command.separator;
      if (this.exited) return this.exitCode;
    }

    return this.last;
  }

  /** Runs one simple command: applies its redirections and assignments, then dispatches the program or builtin. */
  simple(tokens: readonly Token[]): number {
    const words: string[] = [];
    const redirections: [string, string | undefined][] = [];
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index];
      if (token === undefined) continue;
      if (token.kind === "operator" && token.value !== "|") {
        index++;
        const target = tokens[index];
        redirections.push([
          token.value,
          target === undefined ? undefined : this.expand(target.value),
        ]);
      } else if (token.kind === "word") words.push(this.expand(token.value));
    }
    let out = (text: string): void => {
      this.io.out(text);
    };
    let err = (text: string): void => {
      this.io.err(text);
    };
    let stdinText = (): string => this.io.stdinText();
    let outFile: string | null = null;
    let append = false;
    const need = (target: string | undefined, operator: string): string => {
      if (target === undefined) throw new Error(`syntax error: missing target of '${operator}'`);

      return target;
    };
    for (const [operator, target] of redirections) {
      if (operator === ">" || operator === ">|" || operator === "&>" || operator === "1>") {
        if (target !== "/dev/null") {
          outFile = this.abs(need(target, operator));
          append = false;
        } else out = () => undefined;
        if (operator === "&>") err = out;
      } else if (operator === ">>" || operator === "&>>") {
        outFile = this.abs(need(target, operator));
        append = true;
      } else if (operator === "2>") {
        if (target === "/dev/null") err = () => undefined;
      } else if (operator === "2>&1") err = out;
      else if (operator === "1>&2" || (operator === ">&" && target === "2")) out = err;
      else if (operator === "<") {
        const content =
          target === "/dev/null" ? "" : fs.readFileSync(this.abs(need(target, operator)), "utf8");
        stdinText = () => content;
      }
    }
    let buffered = "";
    if (outFile !== null) {
      out = (text) => {
        buffered += text;
      };
    }
    const assignments: [string, string][] = [];
    while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0] ?? "")) {
      const [name = "", ...value] = (words.shift() ?? "").split("=");
      assignments.push([name, value.join("=")]);
    }
    const [command, ...args] = words;
    if (command === undefined) {
      for (const [name, value] of assignments) this.vars.set(name, value);
      this.last = 0;

      return 0;
    }
    const context: ProgramContext = {
      args,
      cwd: this.cwd,
      env: Object.fromEntries([...this.env, ...this.vars, ...assignments]),
      out,
      err,
      stdinText,
      abs: (target) => this.abs(target),
    };
    let code: number;
    try {
      code = this.exec(command, args, context);
    } catch (error) {
      err(`${command}: ${error instanceof Error ? error.message : String(error)}\n`);
      code = FAILURE_STATUS;
    }
    if (outFile !== null) {
      fs.mkdirSync(path.dirname(outFile), { recursive: true });
      fs.writeFileSync(outFile, buffered, { flag: append ? "a" : "w" });
    }
    this.last = code;

    return code;
  }

  /** Evaluates a `test` or `[` expression: a unary file or string test, or `a = b` and `a != b`. */
  private test(args: readonly string[]): boolean {
    const [first, second] = args;
    const exists = (target: string | undefined): boolean =>
      target !== undefined && fs.existsSync(this.abs(target));
    switch (first ?? "") {
      case "-f":
        return exists(second) && fs.statSync(this.abs(second ?? "")).isFile();
      case "-d":
        return exists(second) && fs.statSync(this.abs(second ?? "")).isDirectory();
      case "-e":
      case "-r":
      case "-x":
      case "-s":
        return exists(second);
      case "-n":
        return second !== "";
      case "-z":
        return second === "";
      default:
        if (args[1] === "=" || args[1] === "==") return args[0] === args[2];

        return args[1] === "!=" ? args[0] !== args[2] : false;
    }
  }

  /** Runs a builtin, or the program the command names. */
  exec(command: string, args: readonly string[], context: ProgramContext): number {
    if (IGNORED_BUILTINS.has(command)) return 0;
    if (SHELL_NAMES.has(command)) {
      const flag = args.indexOf("-c");

      return flag >= 0 ? this.child().run(args[scriptIndex(args, flag)] ?? "") : 0;
    }
    switch (command) {
      case "cd": {
        const directory = this.abs(args[0] ?? this.env.get("HOME") ?? "/");
        if (!fs.existsSync(directory)) {
          context.err(`cd: ${args[0] ?? ""}: No such file or directory\n`);

          return FAILURE_STATUS;
        }
        this.cwd = directory;

        return 0;
      }
      case "pwd":
        context.out(`${this.cwd}\n`);

        return 0;
      case "exit":
        this.exited = true;
        this.exitCode = Number(args[0] ?? this.last);

        return this.exitCode;
      case "export":
        for (const argument of args) {
          if (argument.startsWith("-")) continue;
          const [name = "", ...value] = argument.split("=");
          const known = this.vars.get(name);
          if (value.length > 0) this.env.set(name, value.join("="));
          else if (known !== undefined) this.env.set(name, known);
        }

        return 0;
      case "unset":
        for (const name of args) {
          this.vars.delete(name);
          this.env.delete(name);
        }

        return 0;
      case "source":
      case ".":
        return this.child().run(fs.readFileSync(this.abs(args[0] ?? ""), "utf8"));
      case "eval":
        return this.run(args.join(" "));
      case "command": {
        if (args[0] !== "-v") return this.exec(args[0] ?? "", args.slice(1), context);
        const name = args[1] ?? "";
        if (!programs.has(name)) return FAILURE_STATUS;
        context.out(`${name}\n`);

        return 0;
      }
      case "type":
        return programs.has(args[0] ?? "") ? 0 : FAILURE_STATUS;
      case "[":
        return this.test(args.slice(0, -1)) ? 0 : FAILURE_STATUS;
      case "test":
        return this.test(args) ? 0 : FAILURE_STATUS;
      default: {
        const program = programs.get(command.split("/").pop() ?? "");
        if (program) return program(context);
        context.err(`bash: ${command}: command not found\n`);

        return NOT_FOUND_STATUS;
      }
    }
  }
}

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

/** Runs a program by name to completion and returns its exit status. A shell (`bash` or `sh`) runs its `-c` script (and nothing without `-c`); any other name must be one of the shim's programs, or the run throws the spawn error Node raises for a missing executable. */
export function runProgram(
  command: string,
  args: readonly string[],
  options: RunOptions,
  io: Readonly<ShellIo>,
): number {
  const env = { ...(options.env ?? globalThis.process.env) };
  const cwd = path.resolve(options.cwd ?? globalThis.process.cwd());
  const base = command.split("/").pop() ?? "";
  if (base === "bash" || base === "sh") {
    const flag = args.indexOf("-c");

    return flag < 0 ? 0 : new Shell(env, cwd, io).run(args[scriptIndex(args, flag)] ?? "");
  }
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
