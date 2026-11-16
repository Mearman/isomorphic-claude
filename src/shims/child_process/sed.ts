/**
 * `sed` for the shim shell: the address forms (line, `$`, range, `/re/`), the commands `s`, `d`, `p`, `q` and `=`, and the options `-n`, `-e`, `-E`, `-r` and `-i`, which cover what scripts written by the CLI's model use.
 */
import * as fs from "../fs.ts";
import type { Program, ProgramContext } from "./types.ts";

const FAILURE = 1;
const USAGE = 2;

/** One address of a command: a line number, the last line or a pattern. */
type Address =
  | { readonly kind: "line"; readonly line: number }
  | { readonly kind: "last" }
  | { readonly kind: "match"; readonly pattern: RegExp };

interface Command {
  readonly from: Address | undefined;
  readonly to: Address | undefined;
  readonly name: string;
  readonly pattern?: RegExp;
  readonly replacement?: string;
  readonly global?: boolean;
  readonly print?: boolean;
}

class SedError extends Error {}

/** A POSIX basic expression as the JavaScript expression of the same meaning. */
function basicToExtended(source: string): string {
  return source.replace(
    /\\([(){}|+?])|([(){}|+?])/g,
    (_match, escaped: string | undefined, bare: string | undefined) => escaped ?? `\\${bare ?? ""}`,
  );
}

function compile(source: string, extended: boolean, flags: string): RegExp {
  return new RegExp(extended ? source : basicToExtended(source), flags);
}

/** The text up to the next unescaped `delimiter` from `start`, and the index after it. */
function delimited(text: string, start: number, delimiter: string): [string, number] {
  let index = start;
  let out = "";
  while (index < text.length && text[index] !== delimiter) {
    if (text[index] === "\\" && index + 1 < text.length) {
      out += text[index + 1] === delimiter ? delimiter : `\\${text[index + 1] ?? ""}`;
      index += 2;
    } else {
      out += text[index] ?? "";
      index++;
    }
  }
  if (index >= text.length) throw new SedError("unterminated command");

  return [out, index + 1];
}

function parseAddress(
  text: string,
  start: number,
  extended: boolean,
): [Address | undefined, number] {
  const first = text[start] ?? "";
  if (first === "$") return [{ kind: "last" }, start + 1];
  if (/\d/.test(first)) {
    let end = start;
    while (/\d/.test(text[end] ?? "")) end++;

    return [{ kind: "line", line: Number(text.slice(start, end)) }, end];
  }
  if (first === "/") {
    const [source, next] = delimited(text, start + 1, "/");

    return [{ kind: "match", pattern: compile(source, extended, "") }, next];
  }

  return [undefined, start];
}

/** The replacement text in JavaScript syntax: `&` is the match and `\1` the first group. */
function replacementOf(text: string): string {
  return text.replace(/\\(\d)|&|\\&|\$/g, (token, digit: string | undefined) => {
    if (digit !== undefined) return `$${digit}`;
    if (token === "&") return "$&";
    if (token === "\\&") return "&";

    return "$$";
  });
}

function parseScript(script: string, extended: boolean): Command[] {
  const commands: Command[] = [];
  let index = 0;
  while (index < script.length) {
    while (/[\s;]/.test(script[index] ?? "x")) index++;
    if (index >= script.length) break;
    const [from, afterFrom] = parseAddress(script, index, extended);
    let to: Address | undefined;
    index = afterFrom;
    if (from !== undefined && script[index] === ",")
      [to, index] = parseAddress(script, index + 1, extended);
    while (script[index] === " ") index++;
    const name = script[index] ?? "";
    index++;
    if (name === "s") {
      const delimiter = script[index] ?? "/";
      const [source, afterSource] = delimited(script, index + 1, delimiter);
      const [replacement, afterReplacement] = delimited(script, afterSource, delimiter);
      let end = afterReplacement;
      while (/[gpiI]/.test(script[end] ?? "")) end++;
      const flags = script.slice(afterReplacement, end);
      commands.push({
        from,
        to,
        name,
        pattern: compile(source, extended, flags.includes("i") || flags.includes("I") ? "gi" : "g"),
        replacement: replacementOf(replacement),
        global: flags.includes("g"),
        print: flags.includes("p"),
      });
      index = end;
    } else if ("dpq=".includes(name) && name !== "") {
      commands.push({ from, to, name });
    } else {
      throw new SedError(`unknown command: '${name}'`);
    }
  }

  return commands;
}

function matches(address: Address, number: number, last: boolean, line: string): boolean {
  if (address.kind === "line") return number === address.line;
  if (address.kind === "last") return last;

  return address.pattern.test(line);
}

/** Whether `command` applies to this line, updating the open state of a range. */
function selects(
  command: Command,
  active: Map<Command, boolean>,
  position: Readonly<{ number: number; last: boolean; line: string }>,
): boolean {
  const { from, to } = command;
  if (from === undefined) return true;
  const at = (address: Address): boolean =>
    matches(address, position.number, position.last, position.line);
  if (to === undefined) return at(from);
  if (active.get(command) === true) {
    if (at(to)) active.set(command, false);

    return true;
  }
  if (!at(from)) return false;
  const closesNow = at(to) || (to.kind === "line" && to.line <= position.number);
  active.set(command, !closesNow);

  return true;
}

/** The line after a `s` command, and what `p` printed. */
function substitute(command: Command, line: string): { line: string; printed: boolean } {
  const pattern = command.pattern;
  if (pattern === undefined) return { line, printed: false };
  const once = new RegExp(pattern.source, pattern.flags.replace("g", ""));
  if (!once.test(line)) return { line, printed: false };
  const replacement = command.replacement ?? "";
  const replaced =
    command.global === true
      ? line.replace(new RegExp(pattern.source, pattern.flags), replacement)
      : line.replace(once, replacement);

  return { line: replaced, printed: command.print === true };
}

/** Runs `commands` over `text`, honouring `quiet` (`-n`), and returns what sed prints. */
function run(commands: readonly Command[], text: string, quiet: boolean): string {
  const trailing = text.endsWith("\n");
  const lines = text.split("\n");
  if (trailing) lines.pop();
  const active = new Map<Command, boolean>();
  let out = "";
  for (const [index, source] of lines.entries()) {
    const number = index + 1;
    const last = number === lines.length;
    let line = source;
    let deleted = false;
    let quit = false;
    for (const command of commands) {
      if (!selects(command, active, { number, last, line })) continue;
      if (command.name === "d") deleted = true;
      if (command.name === "p") out += `${line}\n`;
      if (command.name === "=") out += `${String(number)}\n`;
      if (command.name === "q") quit = true;
      if (command.name === "s") {
        const result = substitute(command, line);
        line = result.line;
        if (result.printed) out += `${line}\n`;
      }
      if (deleted) break;
    }
    if (!deleted && !quiet) out += `${line}\n`;
    if (quit) break;
  }

  return trailing ? out : out.replace(/\n$/, "");
}

function parseArguments(context: ProgramContext): {
  scripts: string[];
  files: string[];
  quiet: boolean;
  extended: boolean;
  inPlace: boolean;
} {
  const scripts: string[] = [];
  const files: string[] = [];
  let quiet = false;
  let extended = false;
  let inPlace = false;
  const args = context.args;
  for (let index = 0; index < args.length; index++) {
    const argument = args[index] ?? "";
    if (argument === "-e") scripts.push(args[++index] ?? "");
    else if (argument.startsWith("-i")) inPlace = true;
    else if (/^-[nEr]+$/.test(argument)) {
      quiet ||= argument.includes("n");
      extended ||= /[Er]/.test(argument);
    } else if (argument === "--quiet" || argument === "--silent") quiet = true;
    else if (argument === "--regexp-extended") extended = true;
    else if (!argument.startsWith("-") || argument === "-") {
      if (scripts.length === 0) scripts.push(argument);
      else files.push(argument);
    }
  }

  return { scripts, files, quiet, extended, inPlace };
}

export const sed: Program = (context) => {
  const options = parseArguments(context);
  try {
    if (options.scripts.length === 0) throw new SedError("no script command has been given");
    const commands = parseScript(options.scripts.join("\n"), options.extended);
    if (options.files.length === 0) {
      context.out(run(commands, context.stdinText(), options.quiet));

      return 0;
    }
    for (const file of options.files) {
      let text: string;
      try {
        text = fs.readFileSync(context.abs(file), "utf8");
      } catch {
        context.err(`sed: can't read ${file}: No such file or directory\n`);

        return FAILURE;
      }
      const result = run(commands, text, options.quiet);
      if (options.inPlace) fs.writeFileSync(context.abs(file), result);
      else context.out(result);
    }

    return 0;
  } catch (error) {
    if (!(error instanceof SedError)) throw error;
    context.err(`sed: -e expression #1, char 0: ${error.message}\n`);

    return USAGE;
  }
};
