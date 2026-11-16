/**
 * The programs of the `child_process` shim other than the shell: ripgrep (also as `grep`), the coreutils the CLI calls, and stubs for git, ps and tmux that report "not available" the way the real ones would on a machine without them.
 */
import * as fs from "../fs.ts";
import { formatPrintf } from "./shell/printf.ts";
import { decodeAnsiC } from "./shell/expansion.ts";
import { rg } from "./ripgrep.ts";
import { sed } from "./sed.ts";
import type { Program, ProgramContext } from "./types.ts";

const SHELL_ERROR_STATUS = 1;
const LS_ERROR_STATUS = 2;
const GIT_NOT_A_REPOSITORY_STATUS = 128;
const PS_START_AGE_MS = 5000;
const DEFAULT_HEAD_LINES = 10;
const WC_FIELD_WIDTH = 1;

/** The arguments that are not options, in order. */
const operands = (args: readonly string[]): string[] =>
  args.filter((argument) => !argument.startsWith("-"));

/** The text of a file or, with no file, of standard input. */
function textOf(context: ProgramContext, file: string | undefined): string {
  return file === undefined ? context.stdinText() : fs.readFileSync(context.abs(file), "utf8");
}

const echo: Program = (context) => {
  let newline = true;
  let escapes = false;
  let index = 0;
  while (/^-[neE]+$/.test(context.args[index] ?? "")) {
    const flags = (context.args[index] ?? "").slice(1);
    if (flags.includes("n")) newline = false;
    if (flags.includes("e")) escapes = true;
    if (flags.includes("E")) escapes = false;
    index++;
  }
  const text = context.args.slice(index).join(" ");
  context.out(`${escapes ? decodeAnsiC(text) : text}${newline ? "\n" : ""}`);

  return 0;
};

const printf: Program = (context) => {
  const [format, ...values] = context.args;
  if (format === undefined) throw new Error("printf: missing format operand");
  context.out(formatPrintf(format, values));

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
      const all = context.args.some((argument) => /^-[a-zA-Z]*a/.test(argument));
      const names = fs.statSync(context.abs(target)).isDirectory()
        ? fs
            .readdirSync(context.abs(target))
            .filter((name) => all || !name.startsWith("."))
            .sort()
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
  const [lines, file] = countAndFile(context, DEFAULT_HEAD_LINES);
  const text = textOf(context, file);
  const kept = text.replace(/\n$/, "").split("\n").slice(0, lines);
  context.out(text === "" ? "" : `${kept.join("\n")}\n`);

  return 0;
};

/** The line count and the file operand of `head` and `tail`: `-n N`, `-nN` or `-N`, and the first other operand. */
function countAndFile(context: ProgramContext, fallback: number): [number, string | undefined] {
  let count = fallback;
  let file: string | undefined;
  for (let index = 0; index < context.args.length; index++) {
    const argument = context.args[index] ?? "";
    if (argument === "-n") count = Number(context.args[++index]);
    else if (/^-n[0-9]+$/.test(argument)) count = Number(argument.slice(2));
    else if (/^-[0-9]+$/.test(argument)) count = Number(argument.slice(1));
    else if (!argument.startsWith("-") && file === undefined) file = argument;
  }

  return [count, file];
}

const tail: Program = (context) => {
  const [lines, file] = countAndFile(context, DEFAULT_HEAD_LINES);
  const text = textOf(context, file);
  const all = text.replace(/\n$/, "").split("\n");
  context.out(text === "" ? "" : `${all.slice(Math.max(0, all.length - lines)).join("\n")}\n`);

  return 0;
};

const chmod: Program = (context) => {
  const [mode, ...targets] = operands(context.args);
  if (mode === undefined) return failed(context, "chmod", new Error("missing operand"));
  for (const target of targets) {
    try {
      fs.chmodSync(context.abs(target), /^[0-7]+$/.test(mode) ? Number.parseInt(mode, 8) : 0o755);
    } catch (error) {
      return failed(context, `chmod: cannot access '${target}'`, error);
    }
  }

  return 0;
};

const cp: Program = (context) => {
  const recursive = context.args.some((argument) => /^-[a-zA-Z]*[rR]/.test(argument));
  const paths = operands(context.args);
  const destination = paths.pop();
  if (destination === undefined || paths.length === 0)
    return failed(context, "cp", new Error("missing file operand"));
  const target = context.abs(destination);
  const intoDirectory = fs.existsSync(target) && fs.statSync(target).isDirectory();
  for (const source of paths) {
    try {
      const from = context.abs(source);
      const to = intoDirectory ? `${target}/${source.split("/").pop() ?? source}` : target;
      if (fs.statSync(from).isDirectory()) {
        if (!recursive)
          return failed(
            context,
            "cp",
            new Error(`-r not specified; omitting directory '${source}'`),
          );
        copyTree(from, to);
      } else fs.copyFileSync(from, to);
    } catch (error) {
      return failed(context, `cp: cannot stat '${source}'`, error);
    }
  }

  return 0;
};

/** Copies a directory and everything in it. */
function copyTree(from: string, to: string): void {
  fs.mkdirSync(to, { recursive: true });
  for (const name of fs.readdirSync(from)) {
    if (fs.statSync(`${from}/${name}`).isDirectory()) copyTree(`${from}/${name}`, `${to}/${name}`);
    else fs.copyFileSync(`${from}/${name}`, `${to}/${name}`);
  }
}

const mv: Program = (context) => {
  const paths = operands(context.args);
  const destination = paths.pop();
  if (destination === undefined || paths.length === 0)
    return failed(context, "mv", new Error("missing file operand"));
  const target = context.abs(destination);
  const intoDirectory = fs.existsSync(target) && fs.statSync(target).isDirectory();
  for (const source of paths) {
    try {
      fs.renameSync(
        context.abs(source),
        intoDirectory ? `${target}/${source.split("/").pop() ?? source}` : target,
      );
    } catch (error) {
      return failed(context, `mv: cannot stat '${source}'`, error);
    }
  }

  return 0;
};

/** Sleeping would only stall the page, so `sleep` returns at once. */
const sleep: Program = () => 0;

const seq: Program = (context) => {
  const numbers = operands(context.args).map(Number);
  const [first, step, last] =
    numbers.length === 1
      ? [1, 1, numbers[0] ?? 0]
      : numbers.length === 2
        ? [numbers[0] ?? 1, 1, numbers[1] ?? 0]
        : [numbers[0] ?? 1, numbers[1] ?? 1, numbers[2] ?? 0];
  const items: number[] = [];
  for (let value = first; step > 0 ? value <= last : value >= last; value += step)
    items.push(value);
  context.out(items.length === 0 ? "" : `${items.join("\n")}\n`);

  return 0;
};

const sort: Program = (context) => {
  const text = context.args.some((argument) => !argument.startsWith("-"))
    ? operands(context.args)
        .map((file) => textOf(context, file))
        .join("")
    : context.stdinText();
  const numeric = context.args.some((argument) => /^-[a-z]*n/.test(argument));
  const reverse = context.args.some((argument) => /^-[a-z]*r/.test(argument));
  const unique = context.args.some((argument) => /^-[a-z]*u/.test(argument));
  let lines = text
    .replace(/\n$/, "")
    .split("\n")
    .filter((line, index, all) => text !== "" && (line !== "" || index < all.length));
  lines.sort((left, right) =>
    numeric
      ? Number.parseFloat(left) - Number.parseFloat(right) || 0
      : left < right
        ? -1
        : left > right
          ? 1
          : 0,
  );
  if (reverse) lines.reverse();
  if (unique) lines = lines.filter((line, index) => index === 0 || line !== lines[index - 1]);
  context.out(lines.length === 0 ? "" : `${lines.join("\n")}\n`);

  return 0;
};

const uniq: Program = (context) => {
  const [file] = operands(context.args);
  const lines = textOf(context, file).replace(/\n$/, "").split("\n");
  const counts: [string, number][] = [];
  for (const line of lines) {
    const previous = counts[counts.length - 1];
    if (previous?.[0] === line) previous[1]++;
    else counts.push([line, 1]);
  }
  const showCount = context.args.includes("-c");
  context.out(
    counts.length === 0 || lines.join("") === ""
      ? ""
      : `${counts.map(([line, count]) => (showCount ? `${String(count).padStart(7)} ${line}` : line)).join("\n")}\n`,
  );

  return 0;
};

const cut: Program = (context) => {
  let delimiter = "\t";
  let fields: number[] = [];
  let characters: [number, number] | undefined;
  let file: string | undefined;
  for (let index = 0; index < context.args.length; index++) {
    const argument = context.args[index] ?? "";
    if (argument === "-d") delimiter = context.args[++index] ?? "\t";
    else if (argument.startsWith("-d")) delimiter = argument.slice(2);
    else if (argument === "-f" || argument.startsWith("-f")) {
      fields = (argument === "-f" ? (context.args[++index] ?? "") : argument.slice(2))
        .split(",")
        .flatMap((part) => {
          const range = /^(\d+)-(\d*)$/.exec(part);
          if (range === null) return [Number(part)];
          const from = Number(range[1]);
          const to = range[2] === "" ? from + 20 : Number(range[2]);

          return Array.from({ length: to - from + 1 }, (_value, offset) => from + offset);
        });
    } else if (argument === "-c" || argument.startsWith("-c")) {
      const [from = "1", to = from] = (
        argument === "-c" ? (context.args[++index] ?? "1") : argument.slice(2)
      ).split("-");
      characters = [Number(from), to === "" ? Number.MAX_SAFE_INTEGER : Number(to)];
    } else if (!argument.startsWith("-")) file = argument;
  }
  const lines = textOf(context, file).replace(/\n$/, "").split("\n");
  context.out(
    `${lines
      .map((line) =>
        characters === undefined
          ? line
              .split(delimiter)
              .filter((_part, position) => fields.includes(position + 1))
              .join(delimiter)
          : line.slice(characters[0] - 1, characters[1]),
      )
      .join("\n")}\n`,
  );

  return 0;
};

const tr: Program = (context) => {
  const expand = (set: string): string =>
    decodeAnsiC(set).replace(/(.)-(.)/g, (_match, from: string, to: string) =>
      Array.from({ length: to.charCodeAt(0) - from.charCodeAt(0) + 1 }, (_v, offset) =>
        String.fromCharCode(from.charCodeAt(0) + offset),
      ).join(""),
    );
  const [from = "", to] = operands(context.args);
  const deleting = context.args.includes("-d");
  const input = context.stdinText();
  const source = expand(from);
  if (deleting)
    context.out(
      Array.from(input)
        .filter((char) => !source.includes(char))
        .join(""),
    );
  else {
    const target = expand(to ?? "");
    context.out(
      Array.from(input)
        .map((char) =>
          source.includes(char)
            ? (target[Math.min(source.indexOf(char), target.length - 1)] ?? char)
            : char,
        )
        .join(""),
    );
  }

  return 0;
};

const basename: Program = (context) => {
  const [target = "", suffix] = operands(context.args);
  const name = target.replace(/\/+$/, "").split("/").pop() ?? "";
  context.out(
    `${suffix !== undefined && name.endsWith(suffix) && name !== suffix ? name.slice(0, -suffix.length) : name}\n`,
  );

  return 0;
};

const dirname: Program = (context) => {
  const [target = ""] = operands(context.args);
  const trimmed = target.replace(/\/+$/, "");
  const slash = trimmed.lastIndexOf("/");
  context.out(`${slash < 0 ? "." : slash === 0 ? "/" : trimmed.slice(0, slash)}\n`);

  return 0;
};

const tee: Program = (context) => {
  const text = context.stdinText();
  context.out(text);
  for (const file of operands(context.args)) {
    fs.writeFileSync(context.abs(file), text, { flag: context.args.includes("-a") ? "a" : "w" });
  }

  return 0;
};

const uname: Program = (context) => {
  context.out(
    context.args.includes("-a") ? "Linux browser 6.1.0 #1 SMP x86_64 GNU/Linux\n" : "Linux\n",
  );

  return 0;
};

const whoami: Program = (context) => {
  context.out(`${context.env["USER"] ?? "user"}\n`);

  return 0;
};

const date: Program = (context) => {
  const now = new Date();
  const format = context.args.find((argument) => argument.startsWith("+"));
  context.out(
    format === undefined
      ? `${now.toUTCString().replace("GMT", "UTC")}\n`
      : `${format
          .slice(1)
          .replace(/%Y/g, String(now.getUTCFullYear()))
          .replace(/%m/g, String(now.getUTCMonth() + 1).padStart(2, "0"))
          .replace(/%d/g, String(now.getUTCDate()).padStart(2, "0"))
          .replace(/%H/g, String(now.getUTCHours()).padStart(2, "0"))
          .replace(/%M/g, String(now.getUTCMinutes()).padStart(2, "0"))
          .replace(/%S/g, String(now.getUTCSeconds()).padStart(2, "0"))
          .replace(/%s/g, String(Math.floor(now.getTime() / 1000)))}\n`,
  );

  return 0;
};

/** The counts `wc` prints for one text, selected by the flags it was given. */
function wcLine(text: string, flags: ReadonlySet<string>, label: string | undefined): string {
  const counts: [string, number][] = [
    ["l", text.split("\n").length - 1],
    ["w", text.split(/\s+/).filter(Boolean).length],
    ["m", Array.from(text).length],
    ["c", new TextEncoder().encode(text).length],
  ];
  const chosen =
    flags.size === 0
      ? counts.filter(([flag]) => flag !== "m")
      : counts.filter(([flag]) => flags.has(flag));
  const width = flags.size === 1 && label === undefined ? 0 : WC_FIELD_WIDTH;

  return `${chosen.map(([, value]) => String(value).padStart(width)).join(" ")}${label === undefined ? "" : ` ${label}`}\n`;
}

const wc: Program = (context) => {
  const flags = new Set<string>();
  for (const argument of context.args) {
    if (/^-[lwmc]+$/.test(argument))
      for (const flag of argument.slice(1).split("")) flags.add(flag);
  }
  const files = operands(context.args);
  if (files.length === 0) {
    context.out(wcLine(context.stdinText(), flags, undefined));

    return 0;
  }
  let status = 0;
  const totals = { text: "" };
  for (const file of files) {
    try {
      const text = textOf(context, file);
      totals.text += text;
      context.out(wcLine(text, flags, file));
    } catch {
      context.err(`wc: ${file}: No such file or directory\n`);
      status = SHELL_ERROR_STATUS;
    }
  }
  if (files.length > 1) context.out(wcLine(totals.text, flags, "total"));

  return status;
};

const readlink: Program = (context) => {
  const [target] = operands(context.args);
  if (target === undefined) return SHELL_ERROR_STATUS;
  try {
    context.out(
      `${context.args.includes("-f") ? context.abs(target) : fs.readlinkSync(context.abs(target))}\n`,
    );

    return 0;
  } catch {
    return SHELL_ERROR_STATUS;
  }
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
  ["tail", tail],
  ["chmod", chmod],
  ["cp", cp],
  ["mv", mv],
  ["sleep", sleep],
  ["seq", seq],
  ["sort", sort],
  ["uniq", uniq],
  ["cut", cut],
  ["tr", tr],
  ["basename", basename],
  ["dirname", dirname],
  ["tee", tee],
  ["uname", uname],
  ["whoami", whoami],
  ["date", date],
  ["wc", wc],
  ["sed", sed],
  ["readlink", readlink],
  ["env", env],
  ["git", git],
  ["ps", ps],
  ["tmux", tmux],
]);
