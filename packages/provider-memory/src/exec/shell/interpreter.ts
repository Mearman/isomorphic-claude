/**
 * The interpreter of the shim's shell: it runs the parsed commands of `grammar.ts` over the in-memory file system. Scripts, functions, loops, conditionals, pipelines, redirections, arrays and the builtins that scripts use are supported; external programs are the JavaScript implementations in `coreutils.ts`.
 */
import path from "path-browserify";
import * as fs from "../fs-port.ts";
import { programs } from "../coreutils.ts";
import { SHIM_MARKER } from "../../shim-program.ts";
import { findOnPath } from "../path-lookup.ts";
import type { Environment, Program, ProgramContext } from "../types.ts";
import { evaluateArithmetic } from "./arith.ts";
import type { ArithmeticScope } from "./arith.ts";
import { Expander, ExpansionError, arrayKeys } from "./expansion.ts";
import type { ExpansionHost, Variable } from "./expansion.ts";
import { parse, splitWords } from "./parser.ts";
import type {
  Assignment,
  Command,
  DoubleBracket,
  List,
  Pipeline,
  Redirection,
  Simple,
} from "./parser.ts";
import { matchesPattern } from "./pattern.ts";
import { formatPrintf } from "./printf.ts";

const NOT_FOUND_STATUS = 127;
const NOT_EXECUTABLE_STATUS = 126;
const SYNTAX_ERROR_STATUS = 2;
const FAILURE_STATUS = 1;
const MAX_FUNCTION_DEPTH = 200;
const RANDOM_RANGE = 32768;
export const SHELL_NAMES = new Set(["bash", "sh", "zsh", "dash", "ash"]);
const IGNORED_BUILTINS = new Set([
  "umask",
  "alias",
  "unalias",
  "hash",
  "ulimit",
  "bind",
  "complete",
  "compgen",
  "enable",
  "wait",
  "jobs",
  "disown",
  "fg",
  "bg",
  "history",
  "shopt",
  "stty",
]);
/** Programs the shim implements that bash has as builtins, so `command -v` names them without a path. */
const BASH_BUILTIN_PROGRAMS = new Set([
  "echo",
  "printf",
  "pwd",
  "true",
  "false",
  "test",
  ":",
  "kill",
]);
const DECLARATION_BUILTINS = new Set(["declare", "typeset", "local", "export", "readonly"]);
const WRAPPERS = new Set(["nohup", "nice", "time", "timeout", "stdbuf"]);
const POSIX_CLASSES: Record<string, string> = {
  alpha: "a-zA-Z",
  digit: "0-9",
  alnum: "a-zA-Z0-9",
  upper: "A-Z",
  lower: "a-z",
  space: "\\s",
  blank: " \\t",
  punct: "!-\\/:-@\\[-`{-~",
  xdigit: "0-9a-fA-F",
};

/** Where one output stream of a command goes. */
type Sink = (text: string) => void;

/** Standard input: its text, how much has been read, and whether a pipe, a redirection or a write supplied it as opposed to nothing at all. */
class Stdin {
  readonly text: string;

  pos = 0;

  readonly provided: boolean;

  constructor(text: string, provided: boolean) {
    this.text = text;
    this.provided = provided;
  }

  /** Everything not yet read; reading it consumes it. */
  takeRest(): string {
    const rest = this.text.slice(this.pos);
    this.pos = this.text.length;

    return rest;
  }
}

/** The three streams a command runs with, and any further descriptors opened by redirections. */
interface Io {
  out: Sink;
  err: Sink;
  stdin: Stdin;
  fds: Map<number, Sink>;
}

/** Where a shell's output, error output and standard input go. */
export interface ShellIo {
  out: (text: string) => void;
  err: (text: string) => void;
  stdinText: () => string;
}

class ExitSignal extends Error {
  code: number;

  constructor(code: number) {
    super("exit");
    this.code = code;
  }
}

class ReturnSignal extends Error {
  code: number;

  constructor(code: number) {
    super("return");
    this.code = code;
  }
}

class LoopSignal extends Error {
  kind: "break" | "continue";

  levels: number;

  constructor(kind: "break" | "continue", levels: number) {
    super(kind);
    this.kind = kind;
    this.levels = levels;
  }
}

/** A variable with a scalar value. */
function scalar(value: string, exported = false): Variable {
  return { value, array: undefined, assoc: false, exported, readonly: false, integer: false };
}

/** A copy of a variable that shares nothing with it. */
function copyVariable(variable: Variable): Variable {
  return { ...variable, array: variable.array === undefined ? undefined : new Map(variable.array) };
}

/** The scalar a variable reads as: its value, or element 0 of an array. */
function scalarOf(variable: Variable | undefined): string {
  if (variable === undefined) return "";

  return variable.array === undefined ? variable.value : (variable.array.get("0") ?? "");
}

/** A POSIX extended regular expression as a JavaScript one. */
function posixRegex(source: string): RegExp {
  return new RegExp(
    source.replace(/\[:([a-z]+):\]/g, (_match, name: string) => POSIX_CLASSES[name] ?? ""),
    "s",
  );
}

const UNARY_TESTS = new Set([
  "-e",
  "-a",
  "-f",
  "-d",
  "-r",
  "-w",
  "-x",
  "-s",
  "-L",
  "-h",
  "-n",
  "-z",
  "-t",
  "-v",
  "-b",
  "-c",
  "-p",
  "-S",
  "-O",
  "-G",
]);
const BINARY_TESTS = new Set([
  "=",
  "==",
  "!=",
  "<",
  ">",
  "-eq",
  "-ne",
  "-lt",
  "-le",
  "-gt",
  "-ge",
  "-nt",
  "-ot",
  "-ef",
  "=~",
]);

export class Shell {
  private cwd: string;

  private readonly io: ShellIo;

  private globals = new Map<string, Variable>();

  private frames: Map<string, Variable>[] = [];

  private functions = new Map<string, Command>();

  private params: { name: string; args: string[] }[] = [{ name: "bash", args: [] }];

  private options = new Set<string>();

  private traps = new Map<string, string>();

  private last = 0;

  private substitutionStatus: number | undefined;

  private noErrexit = 0;

  private depth = 0;

  private top = true;

  private current: Io;

  private readonly expander: Expander;

  constructor(env: Readonly<Environment>, cwd: string, io: Readonly<ShellIo>) {
    this.cwd = cwd;
    this.io = io;
    for (const [name, value] of Object.entries(env)) {
      if (value !== undefined) this.globals.set(name, scalar(value, true));
    }
    this.globals.set("PWD", scalar(cwd, true));
    this.globals.set("BASH_VERSION", scalar("5.2.0(1)-release"));
    this.expander = new Expander(this.host());
    this.current = this.rootIo();
  }

  private rootIo(): Io {
    const text = this.io.stdinText();

    return {
      out: (chunk) => {
        this.io.out(chunk);
      },
      err: (chunk) => {
        this.io.err(chunk);
      },
      stdin: new Stdin(text, text !== ""),
      fds: new Map(),
    };
  }

  /** The services expansion and arithmetic ask of this shell. */
  private host(): ExpansionHost {
    return {
      lookup: (name) => this.lookup(name),
      assign: (name, value) => {
        this.assignText(name, value);
      },
      positional: () => this.positional(),
      scriptName: () => this.params[this.params.length - 1]?.name ?? "bash",
      status: () => this.last,
      substitute: (script) => this.substitute(script),
      arithmetic: (expression) => this.arithmetic(expression),
      cwd: () => this.cwd,
      option: (name) => this.options.has(name),
    };
  }

  private positional(): string[] {
    return this.params[this.params.length - 1]?.args ?? [];
  }

  /** The absolute form of a path against the shell's working directory. */
  private abs(target: string): string {
    return path.resolve(target.startsWith("/") ? target : path.join(this.cwd, target));
  }

  /** A shell that continues from this one's state without changing it: for subshells, pipeline stages and command substitutions. */
  private fork(io: Io): Shell {
    const copy = new Shell({}, this.cwd, this.io);
    copy.top = false;
    copy.globals = new Map(
      [...this.globals].map(([name, variable]) => [name, copyVariable(variable)]),
    );
    copy.frames = this.frames.map(
      (frame) => new Map([...frame].map(([name, variable]) => [name, copyVariable(variable)])),
    );
    copy.functions = new Map(this.functions);
    copy.params = this.params.map((entry) => ({ name: entry.name, args: [...entry.args] }));
    copy.options = new Set(this.options);
    copy.traps = new Map();
    copy.last = this.last;
    copy.depth = this.depth;
    copy.current = io;

    return copy;
  }

  // ----- variables -----

  private lookup(name: string): Variable | undefined {
    if (name === "RANDOM") return scalar(String(Math.floor(Math.random() * RANDOM_RANGE)));
    for (let index = this.frames.length - 1; index >= 0; index--) {
      const variable = this.frames[index]?.get(name);
      if (variable !== undefined) return variable;
    }

    return this.globals.get(name);
  }

  /** The map that holds a variable, for an assignment: the innermost frame that has it, else the global one. */
  private holder(name: string): Map<string, Variable> {
    for (let index = this.frames.length - 1; index >= 0; index--) {
      const frame = this.frames[index];
      if (frame?.has(name) === true) return frame;
    }

    return this.globals;
  }

  private checkWritable(variable: Variable | undefined, name: string): void {
    if (variable?.readonly === true) throw new ExpansionError(`${name}: readonly variable`);
  }

  /** Sets a scalar, an element of an array (`name[index]`) or element 0 of an array. */
  private setVariable(
    name: string,
    value: string,
    options: Readonly<{ append?: boolean; index?: string | undefined; local?: boolean }> = {},
  ): void {
    const holder =
      options.local === true
        ? (this.frames[this.frames.length - 1] ?? this.globals)
        : this.holder(name);
    const existing = holder.get(name);
    this.checkWritable(existing, name);
    const variable = existing ?? scalar("");
    holder.set(name, variable);
    const text = variable.integer ? String(this.arithmetic(value)) : value;
    if (options.index !== undefined || variable.array !== undefined) {
      variable.array ??= new Map(variable.value === "" ? [] : [["0", variable.value]]);
      const key =
        options.index === undefined
          ? "0"
          : variable.assoc
            ? this.expander.string(options.index)
            : String(this.arithmetic(this.expander.string(options.index)));
      variable.array.set(
        key,
        options.append === true ? (variable.array.get(key) ?? "") + text : text,
      );

      return;
    }
    variable.value = options.append === true ? variable.value + text : text;
  }

  /** Assigns to `name` or `name[subscript]` given as one string, as `${x:=v}` and `printf -v` do. */
  private assignText(target: string, value: string): void {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\[(.*)\]$/.exec(target);
    if (match === null) this.setVariable(target, value);
    else this.setVariable(match[1] ?? "", value, { index: match[2] ?? "" });
  }

  private setArray(
    name: string,
    items: readonly string[],
    options: Readonly<{ append: boolean; local: boolean; assoc?: boolean }>,
  ): void {
    const holder = options.local
      ? (this.frames[this.frames.length - 1] ?? this.globals)
      : this.holder(name);
    const existing = holder.get(name);
    this.checkWritable(existing, name);
    const variable = existing ?? scalar("");
    holder.set(name, variable);
    if (options.assoc === true) variable.assoc = true;
    const map =
      options.append && variable.array !== undefined ? variable.array : new Map<string, string>();
    let next = options.append ? map.size : 0;
    for (const item of items) {
      const keyed = /^\[([^\]]*)\]=(.*)$/s.exec(item);
      if (keyed !== null) {
        const key = variable.assoc ? (keyed[1] ?? "") : String(this.arithmetic(keyed[1] ?? ""));
        map.set(key, keyed[2] ?? "");
        if (!variable.assoc) next = Number(key) + 1;
      } else map.set(String(next++), item);
    }
    variable.array = map;
    variable.value = "";
  }

  private exportedEnvironment(): Environment {
    const env: Environment = {};
    for (const [name, variable] of this.globals)
      if (variable.exported) env[name] = scalarOf(variable);
    for (const frame of this.frames) {
      for (const [name, variable] of frame) if (variable.exported) env[name] = scalarOf(variable);
    }

    return env;
  }

  private arithmetic(expression: string): number {
    const scope: ArithmeticScope = {
      read: (name) => {
        const subscript = /^([A-Za-z_][A-Za-z0-9_]*)\[(-?[0-9]+)\]$/.exec(name);
        if (subscript !== null)
          return this.lookup(subscript[1] ?? "")?.array?.get(subscript[2] ?? "") ?? "";

        return scalarOf(this.lookup(name));
      },
      write: (name, value) => {
        this.assignText(name, String(value));
      },
    };

    return evaluateArithmetic(expression, scope);
  }

  /** Runs a command substitution and returns its output. */
  private substitute(script: string): string {
    let output = "";
    const io: Io = {
      out: (text) => {
        output += text;
      },
      err: this.current.err,
      stdin: this.current.stdin,
      fds: this.current.fds,
    };
    const child = this.fork(io);
    child.runSource(script);
    this.substitutionStatus = child.last;

    return output;
  }

  // ----- entry points -----

  /** Runs a script and returns the status of its last command, or the status given to `exit`. */
  run(source: string): number {
    const io = this.top ? this.rootIo() : this.current;
    this.current = io;

    return this.execute(source);
  }

  /** Runs `bash` or `sh` with these arguments (`-c script`, a script file, or a script on standard input) in this shell's streams. */
  runShellArguments(args: readonly string[]): number {
    this.current = this.rootIo();
    try {
      return this.runShellProgram(args, this.current);
    } catch (error) {
      return this.handleFatal(error);
    }
  }

  /** Runs an executable script file by path with these arguments. */
  runFile(file: string, args: readonly string[]): number {
    this.current = this.rootIo();
    try {
      return this.external(file, args, this.current);
    } catch (error) {
      return this.handleFatal(error);
    }
  }

  private execute(source: string): number {
    let status: number;
    try {
      status = this.runSource(source);
    } catch (error) {
      status = this.handleFatal(error);
    }
    const trap = this.traps.get("EXIT");
    if (trap !== undefined && this.top) {
      this.traps.delete("EXIT");
      try {
        this.runSource(trap);
      } catch (error) {
        status = this.handleFatal(error);
      }
    }

    return status;
  }

  private handleFatal(error: unknown): number {
    if (error instanceof ExitSignal || error instanceof ReturnSignal) return error.code;
    if (error instanceof LoopSignal) return 0;
    throw error;
  }

  /** Parses and runs source in this shell, reporting a syntax error as the shell does. */
  runSource(source: string): number {
    let list: List;
    try {
      list = parse(source);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      this.current.err(`bash: ${error.message}\n`);
      this.last = SYNTAX_ERROR_STATUS;

      return SYNTAX_ERROR_STATUS;
    }

    return this.runList(list, this.current);
  }

  // ----- lists, pipelines, commands -----

  private runList(list: List, io: Io): number {
    let status = this.last;
    for (const item of list) {
      status = this.runAndOr(item, io);
    }

    return status;
  }

  private runAndOr(item: List[number], io: Io): number {
    const conditional = item.rest.length > 0;
    const guarded = (): void => {
      if (conditional) this.noErrexit++;
    };
    const unguarded = (): void => {
      if (conditional) this.noErrexit--;
    };
    let status: number;
    guarded();
    try {
      status = this.runPipeline(item.first, io);
    } finally {
      unguarded();
    }
    let ranLast = !conditional;
    for (const [position, next] of item.rest.entries()) {
      if (next.op === "&&" ? status === 0 : status !== 0) {
        const isLast = position === item.rest.length - 1;
        if (!isLast) this.noErrexit++;
        try {
          status = this.runPipeline(next.pipeline, io);
        } finally {
          if (!isLast) this.noErrexit--;
        }
        ranLast = isLast;
      }
    }
    this.last = status;
    if (
      status !== 0 &&
      ranLast &&
      this.noErrexit === 0 &&
      this.options.has("errexit") &&
      !item.first.negate
    ) {
      throw new ExitSignal(status);
    }

    return status;
  }

  private runPipeline(pipeline: Pipeline, io: Io): number {
    let status: number;
    if (pipeline.commands.length === 1) {
      const [command] = pipeline.commands;
      if (command === undefined) return 0;
      status = this.runCommand(command, io);
    } else {
      status = this.runStages(pipeline.commands, io);
    }
    if (pipeline.negate) status = status === 0 ? 1 : 0;
    this.last = status;

    return status;
  }

  private runStages(commands: readonly Command[], io: Io): number {
    let stdin = io.stdin;
    let status = 0;
    let failure = 0;
    for (const [position, command] of commands.entries()) {
      const isLast = position === commands.length - 1;
      let collected = "";
      const stageIo: Io = {
        out: isLast
          ? io.out
          : (text) => {
              collected += text;
            },
        err: io.err,
        stdin,
        fds: io.fds,
      };
      const child = this.fork(stageIo);
      try {
        status = child.runCommand(command, stageIo);
      } catch (error) {
        if (error instanceof ExitSignal) status = error.code;
        else if (error instanceof ReturnSignal) status = error.code;
        else throw error;
      }
      if (status !== 0) failure = status;
      stdin = new Stdin(collected, true);
    }

    return this.options.has("pipefail") && failure !== 0 ? failure : status;
  }

  private runCommand(command: Command, io: Io): number {
    const redirected = this.redirect(command.redirs, io);
    if (redirected === undefined) return FAILURE_STATUS;
    this.current = redirected;
    let status: number;
    try {
      status = this.dispatch(command, redirected);
    } catch (error) {
      if (
        error instanceof ExpansionError ||
        error instanceof RangeError ||
        error instanceof SyntaxError
      ) {
        redirected.err(`bash: ${error.message}\n`);
        status = error instanceof SyntaxError ? SYNTAX_ERROR_STATUS : FAILURE_STATUS;
        if (
          error instanceof ExpansionError &&
          this.options.has("nounset") &&
          error.message.includes("unbound variable")
        ) {
          throw new ExitSignal(FAILURE_STATUS);
        }
      } else throw error;
    } finally {
      this.current = io;
    }
    this.last = status;

    return status;
  }

  private dispatch(command: Command, io: Io): number {
    switch (command.t) {
      case "simple":
        return this.runSimple(command, io);
      case "if": {
        for (const branch of command.branches) {
          this.noErrexit++;
          let condition: number;
          try {
            condition = this.runList(branch.cond, io);
          } finally {
            this.noErrexit--;
          }
          if (condition === 0) return this.runList(branch.body, io);
        }

        return command.otherwise === undefined ? 0 : this.runList(command.otherwise, io);
      }
      case "while":
        return this.runWhile(command, io);
      case "for":
        return this.runFor(command, io);
      case "arithfor":
        return this.runArithFor(command, io);
      case "case": {
        const subject = this.expander.string(command.subject);
        for (const clause of command.clauses) {
          if (
            clause.patterns.some((pattern) =>
              matchesPattern(subject, this.expander.pattern(pattern)),
            )
          ) {
            return this.runList(clause.body, io);
          }
        }

        return 0;
      }
      case "group":
        return this.runList(command.body, io);
      case "subshell": {
        const child = this.fork(io);
        try {
          return child.runList(command.body, io);
        } catch (error) {
          if (error instanceof ExitSignal || error instanceof ReturnSignal) return error.code;
          throw error;
        }
      }
      case "arith":
        return this.arithmetic(this.expander.string(command.expression)) === 0 ? 1 : 0;
      case "dbracket":
        return this.doubleBracket(command) ? 0 : 1;
      case "function":
        this.functions.set(command.name, command.body);

        return 0;
      default:
        return 0;
    }
  }

  /** Runs a loop body and reports whether the loop should stop, and how many levels a `break` or `continue` still has to unwind. */
  private body(list: List, io: Io): { status: number; stop: boolean } {
    try {
      return { status: this.runList(list, io), stop: false };
    } catch (error) {
      if (!(error instanceof LoopSignal)) throw error;
      if (error.levels > 1) throw new LoopSignal(error.kind, error.levels - 1);

      return { status: this.last, stop: error.kind === "break" };
    }
  }

  private runWhile(command: Extract<Command, { t: "while" }>, io: Io): number {
    let status = 0;
    for (;;) {
      this.noErrexit++;
      let condition: number;
      try {
        condition = this.runList(command.cond, io);
      } finally {
        this.noErrexit--;
      }
      if ((condition === 0) === command.until) break;
      const result = this.body(command.body, io);
      status = result.status;
      if (result.stop) break;
    }

    return status;
  }

  private runFor(command: Extract<Command, { t: "for" }>, io: Io): number {
    const items =
      command.items === undefined
        ? this.positional()
        : command.items.flatMap((item) => this.expander.fields(item));
    let status = 0;
    for (const item of items) {
      this.setVariable(command.name, item);
      const result = this.body(command.body, io);
      status = result.status;
      if (result.stop) break;
    }

    return status;
  }

  private runArithFor(command: Extract<Command, { t: "arithfor" }>, io: Io): number {
    let status = 0;
    this.arithmetic(this.expander.string(command.init));
    while (
      command.cond.trim() === "" ||
      this.arithmetic(this.expander.string(command.cond)) !== 0
    ) {
      const result = this.body(command.body, io);
      status = result.status;
      if (result.stop) break;
      this.arithmetic(this.expander.string(command.step));
    }

    return status;
  }

  // ----- redirections -----

  /** The streams a command runs with after its redirections; undefined, after reporting why, when one fails. */
  private redirect(redirs: readonly Redirection[], io: Io): Io | undefined {
    if (redirs.length === 0) return io;
    const result: Io = { out: io.out, err: io.err, stdin: io.stdin, fds: new Map(io.fds) };
    for (const redirection of redirs) {
      const target =
        redirection.heredoc === undefined ? this.expander.string(redirection.target) : "";
      try {
        const patch = this.redirectionPatch(redirection, target, result);
        if (patch.out !== undefined) result.out = patch.out;
        if (patch.err !== undefined) result.err = patch.err;
        if (patch.stdin !== undefined) result.stdin = patch.stdin;
        if (patch.fds !== undefined) result.fds = patch.fds;
      } catch (error) {
        const message =
          error instanceof Error && /ENOENT|no such file/i.test(error.message)
            ? "No such file or directory"
            : error instanceof Error
              ? error.message
              : String(error);
        io.err(`bash: ${target}: ${message}\n`);

        return undefined;
      }
    }

    return result;
  }

  /** The streams one redirection changes, given the streams in force when it is applied. */
  private redirectionPatch(redirection: Redirection, target: string, current: Io): Partial<Io> {
    const defaultFd = ["<", "<<", "<<<", "<&", "<>"].includes(redirection.op) ? 0 : 1;
    const descriptor = redirection.fd ?? defaultFd;
    const sinkOf = (number: number): Sink | undefined =>
      number === 1 ? current.out : number === 2 ? current.err : current.fds.get(number);
    const assign = (number: number, sink: Sink): Partial<Io> =>
      number === 1
        ? { out: sink }
        : number === 2
          ? { err: sink }
          : { fds: new Map(current.fds).set(number, sink) };
    switch (redirection.op) {
      case "<":
      case "<>": {
        const text =
          target === "/dev/null"
            ? ""
            : target === "/dev/stdin"
              ? current.stdin.takeRest()
              : fs.readFileSync(this.abs(target));

        return { stdin: new Stdin(text, true) };
      }
      case "<<":
        return {
          stdin: new Stdin(
            redirection.heredoc === undefined
              ? ""
              : redirection.heredoc.quoted
                ? redirection.heredoc.body
                : this.expander.heredoc(redirection.heredoc.body),
            true,
          ),
        };
      case "<<<":
        return { stdin: new Stdin(`${target}\n`, true) };
      case ">&":
      case "<&": {
        if (/^[0-9]+$/.test(target)) {
          const source = sinkOf(Number(target));

          return source === undefined ? {} : assign(descriptor, source);
        }
        if (target === "-") return assign(descriptor, () => undefined);
        if (redirection.op !== ">&") return {};
        const sink = this.fileSink(target, false, current);

        return { out: sink, err: sink };
      }
      case "&>":
      case "&>>": {
        const sink = this.fileSink(target, redirection.op === "&>>", current);

        return { out: sink, err: sink };
      }
      default:
        return assign(descriptor, this.fileSink(target, redirection.op === ">>", current));
    }
  }

  /** A sink that writes to a file, truncating it first unless appending, or to one of the special device paths. */
  private fileSink(target: string, append: boolean, current: Io): Sink {
    if (target === "/dev/null") return () => undefined;
    if (target === "/dev/stdout") return current.out;
    if (target === "/dev/stderr") return current.err;
    const file = this.abs(target);
    // A redirection creates the directories above its target: the in-memory tree starts without the ones a real system has.
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (append) fs.writeFileSync(file, "", { flag: "a" });
    else fs.writeFileSync(file, "");

    return (text) => {
      fs.writeFileSync(file, text, { flag: "a" });
    };
  }

  // ----- simple commands -----

  private applyAssignment(assignment: Assignment, local: boolean): void {
    if (assignment.array !== undefined) {
      const items = assignment.array.flatMap((item) =>
        /^\[[^\]]*\]=/.test(item) ? [this.keyedItem(item)] : this.expander.fields(item),
      );
      this.setArray(assignment.name, items, { append: assignment.append, local });

      return;
    }
    const value = this.expander.string(assignment.value);
    this.setVariable(assignment.name, value, {
      append: assignment.append,
      index: assignment.index,
      local,
    });
  }

  private keyedItem(item: string): string {
    const match = /^(\[[^\]]*\]=)(.*)$/s.exec(item);

    return `${match?.[1] ?? ""}${this.expander.string(match?.[2] ?? "")}`;
  }

  /** The status of the last command substitution of the current command, or 0 when it had none. */
  private takeSubstitutionStatus(): number {
    return this.substitutionStatus ?? 0;
  }

  private runSimple(command: Simple, io: Io): number {
    this.substitutionStatus = undefined;
    const raws = command.words;
    const name = raws[0];
    if (name !== undefined && DECLARATION_BUILTINS.has(name)) {
      for (const assignment of command.assigns) this.applyAssignment(assignment, false);

      return this.declaration(name, raws.slice(1), io);
    }
    const argv = raws.flatMap((raw) => this.expander.fields(raw));
    if (argv.length === 0) {
      for (const assignment of command.assigns) this.applyAssignment(assignment, false);

      return this.takeSubstitutionStatus();
    }
    const saved = new Map<string, Variable | undefined>();
    for (const assignment of command.assigns) {
      const holder = this.holder(assignment.name);
      const existing = holder.get(assignment.name);
      saved.set(assignment.name, existing === undefined ? undefined : copyVariable(existing));
      this.applyAssignment(assignment, false);
      const variable = holder.get(assignment.name) ?? this.globals.get(assignment.name);
      if (variable !== undefined) variable.exported = true;
    }
    try {
      return this.invoke(argv[0] ?? "", argv.slice(1), io);
    } finally {
      for (const [variableName, previous] of saved) {
        const holder = this.holder(variableName);
        if (previous === undefined) holder.delete(variableName);
        else holder.set(variableName, previous);
      }
    }
  }

  /** Runs a command by name: a function, a builtin, a script or a program. */
  private invoke(command: string, args: readonly string[], io: Io, skipFunctions = false): number {
    const body = skipFunctions ? undefined : this.functions.get(command);
    if (body !== undefined) return this.callFunction(command, body, args, io);
    const builtin = this.builtin(command, args, io);
    if (builtin !== undefined) return builtin;

    return this.external(command, args, io);
  }

  private callFunction(name: string, body: Command, args: readonly string[], io: Io): number {
    if (this.depth >= MAX_FUNCTION_DEPTH) {
      io.err(`bash: ${name}: maximum function nesting level exceeded\n`);

      return FAILURE_STATUS;
    }
    this.depth++;
    this.frames.push(new Map());
    this.params.push({
      name: this.params[this.params.length - 1]?.name ?? "bash",
      args: [...args],
    });
    try {
      return this.dispatch(body, io);
    } catch (error) {
      if (error instanceof ReturnSignal) return error.code;
      throw error;
    } finally {
      this.params.pop();
      this.frames.pop();
      this.depth--;
    }
  }

  private programContext(args: readonly string[], io: Io): ProgramContext {
    return {
      args,
      cwd: this.cwd,
      env: this.exportedEnvironment(),
      out: io.out,
      err: io.err,
      stdinProvided: io.stdin.provided,
      stdinText: () => io.stdin.takeRest(),
      abs: (target) => this.abs(target),
    };
  }

  /** Runs a script file, a shell, or a JavaScript program; reports a missing command. A shell runs by its name wherever it is asked for, as the shim's own; any other command given as a path runs only when that file exists, and one given by name is the first file of that name on `PATH`, else the built-in program of that name, as on a system with the built-in programs installed. */
  private external(command: string, args: readonly string[], io: Io): number {
    const base = command.split("/").pop() ?? "";
    if (SHELL_NAMES.has(base)) return this.runShellProgram(args, io);
    if (command.includes("/")) {
      const file = this.abs(command);
      if (!fs.existsSync(file)) {
        io.err(`bash: ${command}: No such file or directory\n`);

        return NOT_FOUND_STATUS;
      }
      if (fs.statSync(file).isDirectory()) {
        io.err(`bash: ${command}: Is a directory\n`);

        return NOT_EXECUTABLE_STATUS;
      }

      return this.runScriptFile(file, command, args, io);
    }
    const found = findOnPath(command, this.exportedEnvironment()["PATH"], this.cwd);
    if (found !== undefined) return this.runScriptFile(found, command, args, io);
    const program = programs.get(base);
    if (program !== undefined) return this.runBuiltIn(program, command, args, io);
    io.err(`bash: ${command}: command not found\n`);

    return NOT_FOUND_STATUS;
  }

  /** Runs a built-in program, reporting what it throws as its failure under the name it was run by. */
  private runBuiltIn(program: Program, shown: string, args: readonly string[], io: Io): number {
    try {
      return program(this.programContext(args, io));
    } catch (error) {
      io.err(`${shown}: ${error instanceof Error ? error.message : String(error)}\n`);

      return FAILURE_STATUS;
    }
  }

  /** Runs a file as a shell script in a new shell with the given arguments; a file holding the shim marker runs the built-in program of its name instead. */
  private runScriptFile(file: string, shown: string, args: readonly string[], io: Io): number {
    const text = fs.readFileSync(file);
    const program = text === SHIM_MARKER ? programs.get(path.basename(file)) : undefined;
    if (program !== undefined) return this.runBuiltIn(program, shown, args, io);
    const shebang = /^#!\s*(\S+)(?:\s+(\S+))?/.exec(text);
    if (shebang !== null) {
      const interpreter =
        (shebang[1] ?? "").split("/").pop() === "env"
          ? (shebang[2] ?? "")
          : ((shebang[1] ?? "").split("/").pop() ?? "");
      if (!SHELL_NAMES.has(interpreter)) {
        io.err(`bash: ${shown}: ${shebang[1] ?? ""}: bad interpreter: No such file or directory\n`);

        return NOT_EXECUTABLE_STATUS;
      }
    }

    return this.freshShell(shown, args, io).execute(text);
  }

  /** A new shell for a script or `bash -c`: only the exported environment carries over. */
  private freshShell(name: string, args: readonly string[], io: Io): Shell {
    const child = new Shell(this.exportedEnvironment(), this.cwd, this.io);
    child.top = true;
    child.params = [{ name, args: [...args] }];
    child.current = io;

    return child;
  }

  /** Runs `bash` or `sh` with its arguments: `-c script`, a script file, or a script on standard input. */
  private runShellProgram(args: readonly string[], io: Io): number {
    let index = 0;
    let script: string | undefined;
    const options = new Set<string>();
    while (index < args.length) {
      const arg = args[index] ?? "";
      if (arg === "--") {
        index++;
        break;
      }
      if (arg === "-o" || arg === "+o") {
        options.add(args[index + 1] ?? "");
        index += 2;
        continue;
      }
      if (!arg.startsWith("-") || arg === "-") break;
      for (const flag of arg.slice(1)) {
        if (flag === "e") options.add("errexit");
        else if (flag === "u") options.add("nounset");
        else if (flag === "c") script = "";
      }
      index++;
      if (script === "" && arg.includes("c")) {
        while (index < args.length - 1 && (args[index] ?? "").startsWith("-")) index++;
        script = args[index] ?? "";
        index++;
        break;
      }
    }
    const rest = args.slice(index);
    let child: Shell;
    let text: string;
    if (script !== undefined) {
      child = this.freshShell(rest[0] ?? "bash", rest.slice(1), io);
      text = script;
    } else if (rest[0] !== undefined) {
      const file = this.abs(rest[0]);
      if (!fs.existsSync(file)) {
        io.err(`bash: ${rest[0]}: No such file or directory\n`);

        return NOT_FOUND_STATUS;
      }
      child = this.freshShell(rest[0], rest.slice(1), io);
      text = fs.readFileSync(file);
    } else {
      child = this.freshShell("bash", [], io);
      text = io.stdin.takeRest();
    }
    for (const option of options) child.options.add(option);

    return child.execute(text);
  }

  // ----- builtins -----

  private builtin(name: string, args: readonly string[], io: Io): number | undefined {
    if (IGNORED_BUILTINS.has(name)) return 0;
    if (WRAPPERS.has(name)) {
      const skip =
        name === "timeout"
          ? 1
          : name === "nice" && args[0] === "-n"
            ? 2
            : name === "nice" || name === "nohup" || name === "time" || name === "stdbuf"
              ? this.leadingFlags(args)
              : 0;
      const inner = args.slice(name === "timeout" ? this.leadingFlags(args) + 1 : skip);

      return inner.length === 0 ? 0 : this.invoke(inner[0] ?? "", inner.slice(1), io);
    }
    switch (name) {
      case ":":
        return 0;
      case "cd":
        return this.changeDirectory(args, io);
      case "pwd":
        io.out(`${this.cwd}\n`);

        return 0;
      case "exit":
        throw new ExitSignal(args[0] === undefined ? this.last : Number(args[0]) & 255);
      case "return":
        throw new ReturnSignal(args[0] === undefined ? this.last : Number(args[0]) & 255);
      case "break":
      case "continue":
        throw new LoopSignal(name, Math.max(1, Number(args[0] ?? 1)));
      case "unset":
        return this.unset(args);
      case "shift": {
        const frame = this.params[this.params.length - 1];
        const count = Number(args[0] ?? 1);
        if (frame === undefined || count > frame.args.length) return FAILURE_STATUS;
        frame.args = frame.args.slice(count);

        return 0;
      }
      case "set":
        return this.set(args, io);
      case "source":
      case ".":
        return this.source(args, io);
      case "eval":
        return this.runSourceIn(args.join(" "), io);
      case "exec":
        if (args.length === 0) return 0;
        throw new ExitSignal(this.invoke(args[0] ?? "", args.slice(1), io));
      case "command":
        return this.commandBuiltin(args, io);
      case "builtin":
        return this.builtin(args[0] ?? "", args.slice(1), io) ?? FAILURE_STATUS;
      case "type":
        return this.type(args, io);
      case "which": {
        const found = args.filter((argument) => this.commandKind(argument) === "file");
        for (const argument of found) io.out(`/usr/bin/${argument}\n`);

        return found.length === args.length ? 0 : FAILURE_STATUS;
      }
      case "[":
        return this.test(args.slice(0, args[args.length - 1] === "]" ? -1 : undefined), false)
          ? 0
          : 1;
      case "test":
        return this.test(args, false) ? 0 : 1;
      case "let":
        return this.let(args);
      case "read":
        return this.read(args, io);
      case "printf":
        return args[0] === "-v" ? this.printf(args, io) : undefined;
      case "trap":
        if (args.length >= 2 && args[0] !== "-")
          for (const signal of args.slice(1))
            this.traps.set(signal.replace(/^SIG/, ""), args[0] ?? "");

        return 0;
      case "getopts":
        return this.getopts(args);
      case "mapfile":
      case "readarray":
        return this.mapfile(args, io);
      case "env":
        return this.env(args, io);
      case "local":
      case "declare":
      case "typeset":
      case "export":
      case "readonly":
        return this.declaration(name, args, io);
      default:
        return undefined;
    }
  }

  private leadingFlags(args: readonly string[]): number {
    let count = 0;
    while ((args[count] ?? "").startsWith("-") && args[count] !== undefined) count++;

    return count;
  }

  private runSourceIn(text: string, io: Io): number {
    const saved = this.current;
    this.current = io;
    try {
      return this.runSource(text);
    } finally {
      this.current = saved;
    }
  }

  private changeDirectory(args: readonly string[], io: Io): number {
    const argument = args.find((item) => !item.startsWith("-") || item === "-");
    const home = scalarOf(this.lookup("HOME"));
    const target =
      argument === "-" ? scalarOf(this.lookup("OLDPWD")) : (argument ?? (home === "" ? "/" : home));
    const directory = this.abs(target === "" ? "/" : target);
    if (!fs.existsSync(directory) || !fs.statSync(directory).isDirectory()) {
      io.err(`bash: cd: ${argument ?? ""}: No such file or directory\n`);

      return FAILURE_STATUS;
    }
    this.globals.set("OLDPWD", scalar(this.cwd, true));
    this.cwd = directory;
    this.globals.set("PWD", scalar(directory, true));
    if (argument === "-") io.out(`${directory}\n`);

    return 0;
  }

  private unset(args: readonly string[]): number {
    let status = 0;
    for (const argument of args) {
      if (argument === "-v" || argument === "-f") continue;
      if (args[0] === "-f") {
        this.functions.delete(argument);
        continue;
      }
      const element = /^([A-Za-z_][A-Za-z0-9_]*)\[(.*)\]$/.exec(argument);
      if (element !== null) {
        const variable = this.lookup(element[1] ?? "");
        if (variable?.array !== undefined)
          variable.array.delete(
            variable.assoc
              ? this.expander.string(element[2] ?? "")
              : String(this.arithmetic(element[2] ?? "")),
          );
        continue;
      }
      const holder = this.holder(argument);
      if (holder.get(argument)?.readonly === true) status = FAILURE_STATUS;
      else holder.delete(argument);
    }

    return status;
  }

  private set(args: readonly string[], io: Io): number {
    if (args.length === 0) {
      for (const [name, variable] of [...this.globals].sort(([left], [right]) =>
        left.localeCompare(right),
      ))
        io.out(`${name}=${scalarOf(variable)}\n`);

      return 0;
    }
    let index = 0;
    while (index < args.length) {
      const arg = args[index] ?? "";
      if (arg === "--") {
        index++;
        break;
      }
      if (arg === "-o" || arg === "+o") {
        const option = args[index + 1] ?? "";
        if (arg === "-o") this.options.add(option);
        else this.options.delete(option);
        index += 2;
        continue;
      }
      if (!/^[-+][a-zA-Z]+$/.test(arg)) break;
      const on = arg.startsWith("-");
      for (const flag of arg.slice(1)) {
        if (flag === "o") {
          const option = args[index + 1] ?? "";
          if (on) this.options.add(option);
          else this.options.delete(option);
          index++;
          continue;
        }
        const option = { e: "errexit", u: "nounset", f: "noglob" }[flag];
        if (option === undefined) continue;
        if (on) this.options.add(option);
        else this.options.delete(option);
      }
      index++;
    }
    if (index < args.length || args[index - 1] === "--") {
      const frame = this.params[this.params.length - 1];
      if (frame !== undefined) frame.args = args.slice(index);
    }

    return 0;
  }

  private source(args: readonly string[], io: Io): number {
    const file = args[0];
    if (file === undefined) return FAILURE_STATUS;
    const resolved = this.abs(file);
    if (!fs.existsSync(resolved)) {
      io.err(`bash: ${file}: No such file or directory\n`);

      return FAILURE_STATUS;
    }
    const frame = this.params[this.params.length - 1];
    const previous = frame?.args;
    if (frame !== undefined && args.length > 1) frame.args = args.slice(1);
    try {
      return this.runSourceIn(fs.readFileSync(resolved), io);
    } catch (error) {
      if (error instanceof ReturnSignal) return error.code;
      throw error;
    } finally {
      if (frame !== undefined && previous !== undefined && args.length > 1) frame.args = previous;
    }
  }

  private commandKind(name: string): "function" | "builtin" | "file" | undefined {
    if (this.functions.has(name)) return "function";
    const probe = new Set([
      ":",
      "cd",
      "pwd",
      "exit",
      "return",
      "break",
      "continue",
      "unset",
      "shift",
      "set",
      "source",
      ".",
      "eval",
      "exec",
      "command",
      "builtin",
      "type",
      "[",
      "test",
      "let",
      "read",
      "printf",
      "which",
      "trap",
      "getopts",
      "mapfile",
      "readarray",
      "env",
      "local",
      "declare",
      "typeset",
      "export",
      "readonly",
      ...IGNORED_BUILTINS,
      ...WRAPPERS,
    ]);
    if (probe.has(name)) return "builtin";
    if (SHELL_NAMES.has(name) || programs.has(name.split("/").pop() ?? "")) return "file";

    return undefined;
  }

  private commandBuiltin(args: readonly string[], io: Io): number {
    const flag = args[0];
    if (flag === "-v" || flag === "-V") {
      let status = 0;
      for (const name of args.slice(1)) {
        const kind = this.commandKind(name);
        if (kind === undefined) status = FAILURE_STATUS;
        else
          io.out(
            flag === "-v"
              ? `${kind === "file" && !BASH_BUILTIN_PROGRAMS.has(name) ? `/usr/bin/${name}` : name}\n`
              : `${name} is ${kind === "file" ? `/usr/bin/${name}` : `a shell ${kind}`}\n`,
          );
      }

      return status;
    }

    return this.invoke(args[0] ?? "", args.slice(1), io, true);
  }

  private type(args: readonly string[], io: Io): number {
    let status = 0;
    for (const name of args.filter((argument) => !argument.startsWith("-"))) {
      const kind = this.commandKind(name);
      if (kind === undefined) {
        io.err(`bash: type: ${name}: not found\n`);
        status = FAILURE_STATUS;
      } else io.out(`${name} is ${kind === "file" ? `/usr/bin/${name}` : `a shell ${kind}`}\n`);
    }

    return status;
  }

  private let(args: readonly string[]): number {
    let value = 0;
    for (const expression of args) value = this.arithmetic(expression);

    return value === 0 ? 1 : 0;
  }

  /** `env`: print the environment, or run a command with extra or fewer variables. */
  private env(args: readonly string[], io: Io): number {
    let index = 0;
    let clear = false;
    const removed: string[] = [];
    const added: [string, string][] = [];
    for (; index < args.length; index++) {
      const arg = args[index] ?? "";
      if (arg === "-i" || arg === "-") clear = true;
      else if (arg === "-u") removed.push(args[++index] ?? "");
      else if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(arg))
        added.push([arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)]);
      else break;
    }
    const command = args.slice(index);
    const kept = Object.entries(clear ? {} : this.exportedEnvironment()).filter(
      ([name]) => !removed.includes(name),
    );
    const base = Object.fromEntries([...kept, ...added]);
    if (command.length === 0) {
      for (const [name, value] of Object.entries(base)) io.out(`${name}=${value ?? ""}\n`);

      return 0;
    }
    const child = this.freshShell("bash", [], io);
    child.globals = new Map(
      Object.entries(base).map(([name, value]): [string, Variable] => [
        name,
        scalar(value ?? "", true),
      ]),
    );
    child.functions = new Map();

    return child.invoke(command[0] ?? "", command.slice(1), io);
  }

  private printf(args: readonly string[], io: Io): number {
    let target: string | undefined;
    let rest = args;
    if (args[0] === "-v") {
      target = args[1];
      rest = args.slice(2);
    }
    const [format, ...values] = rest;
    if (format === undefined) {
      io.err("bash: printf: usage: printf [-v var] format [arguments]\n");

      return FAILURE_STATUS;
    }
    const text = formatPrintf(format, values);
    if (target === undefined) io.out(text);
    else this.assignText(target, text);

    return 0;
  }

  private read(args: readonly string[], io: Io): number {
    let raw = false;
    let delimiter = "\n";
    let arrayName: string | undefined;
    let limit: number | undefined;
    const names: string[] = [];
    for (let index = 0; index < args.length; index++) {
      const arg = args[index] ?? "";
      if (arg === "-r") raw = true;
      else if (arg === "-d") delimiter = args[++index] ?? "\n";
      else if (arg === "-a") arrayName = args[++index];
      else if (arg === "-n" || arg === "-N") limit = Number(args[++index]);
      else if (arg === "-p" || arg === "-t" || arg === "-u") index++;
      else if (arg === "-s" || arg === "-e") continue;
      else names.push(arg);
    }
    const stdin = io.stdin;
    if (stdin.pos >= stdin.text.length) {
      for (const name of names) this.setVariable(name, "");

      return FAILURE_STATUS;
    }
    let end = delimiter === "" ? stdin.text.length : stdin.text.indexOf(delimiter, stdin.pos);
    const found = end >= 0;
    if (!found) end = stdin.text.length;
    if (limit !== undefined) end = Math.min(end, stdin.pos + limit);
    let line = stdin.text.slice(stdin.pos, end);
    stdin.pos = Math.min(
      stdin.text.length,
      end + (found && limit === undefined ? delimiter.length : 0),
    );
    if (!raw) line = line.replace(/\\\n/g, "").replace(/\\(.)/g, "$1");
    const ifs = this.lookup("IFS")?.value ?? " \t\n";
    const targets = arrayName === undefined ? (names.length === 0 ? ["REPLY"] : names) : [];
    if (arrayName !== undefined) {
      const words =
        ifs === ""
          ? [line]
          : line
              .split(new RegExp(`[${ifs.replace(/[\]\\^-]/g, "\\$&")}]+`))
              .filter((word) => word !== "");
      this.setArray(arrayName, words, { append: false, local: false });

      return found || limit !== undefined ? 0 : FAILURE_STATUS;
    }
    if (ifs === "" || (targets.length === 1 && names.length === 0)) {
      this.setVariable(targets[0] ?? "REPLY", line);

      return found || limit !== undefined ? 0 : FAILURE_STATUS;
    }
    const separators = new RegExp(`[${ifs.replace(/[\]\\^-]/g, "\\$&")}]+`);
    let remainder = line.replace(new RegExp(`^[${ifs.replace(/[\]\\^-]/g, "\\$&")}]+`), "");
    for (const [position, name] of targets.entries()) {
      if (position === targets.length - 1) {
        this.setVariable(
          name,
          remainder.replace(new RegExp(`[${ifs.replace(/[\]\\^-]/g, "\\$&")}]+$`), ""),
        );
        break;
      }
      const match = separators.exec(remainder);
      if (match === null) {
        this.setVariable(name, remainder);
        remainder = "";
      } else {
        this.setVariable(name, remainder.slice(0, match.index));
        remainder = remainder.slice(match.index + match[0].length);
      }
    }

    return found || limit !== undefined ? 0 : FAILURE_STATUS;
  }

  private mapfile(args: readonly string[], io: Io): number {
    const names = args.filter((argument) => !argument.startsWith("-"));
    const trim = args.includes("-t");
    const rest = io.stdin.takeRest();
    const lines = rest === "" ? [] : rest.split(/(?<=\n)/);
    this.setArray(
      names[0] ?? "MAPFILE",
      trim ? lines.map((line) => line.replace(/\n$/, "")) : lines,
      { append: false, local: false },
    );

    return 0;
  }

  private getopts(args: readonly string[]): number {
    const [spec = "", variable = "opt", ...given] = args;
    const words = given.length > 0 ? given : this.positional();
    let index = Number(scalarOf(this.lookup("OPTIND")) || 1);
    const silent = spec.startsWith(":");
    const letters = silent ? spec.slice(1) : spec;
    const word = words[index - 1];
    if (word === undefined || !word.startsWith("-") || word === "-" || word === "--") {
      this.setVariable(variable, "?");
      if (word === "--") this.setVariable("OPTIND", String(index + 1));

      return FAILURE_STATUS;
    }
    const offset = Number(scalarOf(this.lookup("__OPTOFFSET")) || 1);
    const flag = word.charAt(offset);
    const position = letters.indexOf(flag);
    const advance = (): void => {
      if (offset + 1 >= word.length) {
        this.setVariable("OPTIND", String(index + 1));
        this.setVariable("__OPTOFFSET", "1");
      } else this.setVariable("__OPTOFFSET", String(offset + 1));
    };
    if (position < 0 || flag === ":") {
      this.setVariable(variable, "?");
      advance();

      return 0;
    }
    this.setVariable(variable, flag);
    if (letters.charAt(position + 1) === ":") {
      if (offset + 1 < word.length) this.setVariable("OPTARG", word.slice(offset + 1));
      else {
        index++;
        this.setVariable("OPTARG", words[index - 1] ?? "");
      }
      this.setVariable("OPTIND", String(index + 1));
      this.setVariable("__OPTOFFSET", "1");
    } else advance();

    return 0;
  }

  /** `declare`, `local`, `export` and `readonly`: the arguments arrive unexpanded so that array literals and assignments keep their form. */
  private declaration(name: string, raws: readonly string[], io: Io): number {
    const flags = new Set<string>();
    const targets: string[] = [];
    for (const raw of raws) {
      if (/^[-+][A-Za-z]+$/.test(raw) && targets.length === 0)
        for (const flag of raw.slice(1)) flags.add(flag);
      else targets.push(raw);
    }
    const local =
      name === "local" ||
      ((name === "declare" || name === "typeset") && this.frames.length > 0 && !flags.has("g"));
    if (name === "local" && this.frames.length === 0) {
      io.err("bash: local: can only be used in a function\n");

      return FAILURE_STATUS;
    }
    if (flags.has("p") || (targets.length === 0 && name !== "local"))
      return this.printDeclarations(targets, io);
    for (const raw of targets) {
      const match = /^([A-Za-z_][A-Za-z0-9_]*)(?:\[([^\]]*)\])?(\+?)(=)?(.*)$/s.exec(raw);
      if (match === null) {
        for (const field of this.expander.fields(raw))
          io.err(`bash: ${name}: \`${field}': not a valid identifier\n`);

        return FAILURE_STATUS;
      }
      const [, variableName = "", index, plus, equals, value = ""] = match;
      const array =
        equals === "=" && value.startsWith("(") && value.endsWith(")")
          ? splitWords(value.slice(1, -1))
          : undefined;
      if (flags.has("A") || flags.has("a")) {
        const holder = local
          ? (this.frames[this.frames.length - 1] ?? this.globals)
          : this.holder(variableName);
        const existing = holder.get(variableName) ?? scalar("");
        holder.set(variableName, existing);
        existing.array ??= new Map();
        if (flags.has("A")) existing.assoc = true;
      }
      if (array !== undefined) {
        this.setArray(
          variableName,
          array.flatMap((item) =>
            /^\[[^\]]*\]=/.test(item) ? [this.keyedItem(item)] : this.expander.fields(item),
          ),
          { append: plus === "+", local, assoc: flags.has("A") },
        );
      } else if (equals === "=") {
        this.setVariable(variableName, this.expander.string(value), {
          append: plus === "+",
          index,
          local,
        });
      } else if (local && this.frames[this.frames.length - 1]?.has(variableName) !== true) {
        this.frames[this.frames.length - 1]?.set(variableName, scalar(""));
      } else if (
        this.lookup(variableName) === undefined &&
        !flags.has("x") &&
        !flags.has("r") &&
        name !== "export"
      ) {
        (local ? (this.frames[this.frames.length - 1] ?? this.globals) : this.globals).set(
          variableName,
          scalar(""),
        );
      }
      const variable = this.lookup(variableName);
      if (variable === undefined) {
        if (name === "export" || flags.has("x"))
          this.globals.set(variableName, { ...scalar(""), exported: true });
        continue;
      }
      if (name === "export" || flags.has("x")) variable.exported = !flags.has("n");
      if (flags.has("i")) variable.integer = true;
      if (name === "readonly" || flags.has("r")) variable.readonly = true;
    }

    return 0;
  }

  private printDeclarations(names: readonly string[], io: Io): number {
    const entries = names.length === 0 ? [...this.globals.keys()].sort() : names;
    for (const entry of entries) {
      const variable = this.lookup(entry);
      if (variable === undefined) {
        if (names.length > 0) return FAILURE_STATUS;
        continue;
      }
      const attributes = `${variable.array === undefined ? "-" : variable.assoc ? "A" : "a"}${variable.exported ? "x" : ""}${variable.readonly ? "r" : ""}`;
      const shown =
        variable.array === undefined
          ? `"${variable.value}"`
          : `(${arrayKeys(variable)
              .map((key) => `[${key}]="${variable.array?.get(key) ?? ""}"`)
              .join(" ")})`;
      io.out(
        `declare ${attributes === "-" ? "--" : attributes.startsWith("-") ? attributes : `-${attributes}`} ${entry}=${shown}\n`,
      );
    }

    return 0;
  }

  // ----- tests -----

  private doubleBracket(command: DoubleBracket): boolean {
    const words = splitWords(command.expression);

    return this.testExpression(words, true);
  }

  private test(args: readonly string[], extended: boolean): boolean {
    return this.testExpression(args, extended);
  }

  /** Evaluates the operands of `[`, `test` or `[[`. For `[[` they are source words and expand lazily; for the others they are already expanded. */
  private testExpression(tokens: readonly string[], extended: boolean): boolean {
    let position = 0;
    let or: () => boolean = () => false;
    const value = (token: string): string => (extended ? this.expander.string(token) : token);
    const pattern = (token: string): string =>
      extended ? this.expander.pattern(token) : token.replace(/[\\*?[]/g, "\\$&");
    const peek = (offset = 0): string | undefined => tokens[position + offset];
    const compareNumbers = (operator: string, left: string, right: string): boolean => {
      const a = extended ? this.arithmetic(left) : Number(left);
      const b = extended ? this.arithmetic(right) : Number(right);
      switch (operator) {
        case "-eq":
          return a === b;
        case "-ne":
          return a !== b;
        case "-lt":
          return a < b;
        case "-le":
          return a <= b;
        case "-gt":
          return a > b;
        default:
          return a >= b;
      }
    };
    const unary = (operator: string, operand: string): boolean => {
      const file = this.abs(operand);
      switch (operator) {
        case "-n":
          return operand !== "";
        case "-z":
          return operand === "";
        case "-e":
        case "-a":
        case "-r":
        case "-w":
        case "-x":
          return operand !== "" && fs.existsSync(file);
        case "-f":
          return operand !== "" && fs.existsSync(file) && fs.statSync(file).isFile();
        case "-d":
          return operand !== "" && fs.existsSync(file) && fs.statSync(file).isDirectory();
        case "-s":
          return operand !== "" && fs.existsSync(file) && fs.statSync(file).size > 0;
        case "-v":
          return this.lookup(operand) !== undefined;
        default:
          return false;
      }
    };
    const primary = (): boolean => {
      const token = peek();
      if (token === undefined) return false;
      if (token === "(") {
        position++;
        const result = or();
        if (peek() === ")") position++;

        return result;
      }
      const remaining = tokens.length - position;
      if (token === "!" && remaining > 1) {
        position++;

        return !primary();
      }
      if (
        UNARY_TESTS.has(token) &&
        remaining >= 2 &&
        !(remaining >= 3 && BINARY_TESTS.has(peek(1) ?? ""))
      ) {
        position += 2;

        return unary(token, value(peek(-1) ?? ""));
      }
      const operator = peek(1);
      if (operator !== undefined && BINARY_TESTS.has(operator) && remaining >= 3) {
        const right = peek(2) ?? "";
        position += 3;
        const left = value(token);
        switch (operator) {
          case "=":
          case "==":
            return extended ? matchesPattern(left, pattern(right)) : left === value(right);
          case "!=":
            return extended ? !matchesPattern(left, pattern(right)) : left !== value(right);
          case "<":
            return left < value(right);
          case ">":
            return left > value(right);
          case "=~": {
            const match = posixRegex(this.expander.string(right)).exec(left);
            const matches = match === null ? [] : Array.from(match);
            this.setArray("BASH_REMATCH", matches, { append: false, local: false });

            return match !== null;
          }
          case "-nt":
          case "-ot":
          case "-ef":
            return false;
          default:
            return compareNumbers(operator, left, value(right));
        }
      }
      position++;

      return value(token) !== "";
    };
    const and = (): boolean => {
      let result = primary();
      while (peek() === "&&" || (!extended && peek() === "-a")) {
        position++;
        const right = primary();
        result = result && right;
      }

      return result;
    };
    or = (): boolean => {
      let result = and();
      while (peek() === "||" || (!extended && peek() === "-o")) {
        position++;
        const right = and();
        result = result || right;
      }

      return result;
    };
    if (tokens.length === 0) return false;

    return or();
  }
}
