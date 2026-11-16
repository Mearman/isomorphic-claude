/**
 * A ripgrep subset over the in-memory file system: patterns (regular expressions or fixed strings), globs, context lines, counts, file lists and `--json` output with byte offsets. Also serves `grep`.
 */
import path from "path-browserify";
import * as fs from "../fs.ts";
import type { Program, ProgramContext } from "./types.ts";

/** Debug trace of the first ripgrep invocations of a run, so a failing search can be reproduced from the page; bounded. */
declare global {
  var __RGLOG: string[] | undefined;
}

const RGLOG_LIMIT = 12;
const RGLOG_ARGS_LENGTH = 900;
const NO_MATCH = 1;
const ERROR_STATUS = 2;
const FIXED_ESCAPE = /[.*+?^${}()|[\]\\]/g;
const GLOB_ESCAPE = /[.+^$()|[\]\\]/g;

/** Flags that take a value which the subset reads and ignores. */
const IGNORED_VALUE_FLAGS = new Set([
  "--max-columns",
  "-t",
  "--type",
  "-T",
  "--type-not",
  "--max-filesize",
  "--sortr",
  "--sort",
]);

const ZERO_TIME = { secs: 0, nanos: 0, human: "0.000000s" };

/** Compiles a glob (`*`, `**`, `?` and `{a,b}`) to an anchored regular expression. An unmatched `{` is a literal brace. */
function globToRe(glob: string): RegExp {
  let source = "";
  for (let index = 0; index < glob.length; index++) {
    const char = glob.charAt(index);
    if (char === "*") {
      if (glob.charAt(index + 1) === "*") {
        source += ".*";
        index++;
        if (glob.charAt(index + 1) === "/") index++;
      } else source += "[^/]*";
    } else if (char === "?") source += "[^/]";
    else if (char === "{" && glob.includes("}", index)) {
      const end = glob.indexOf("}", index);
      source += `(?:${glob
        .slice(index + 1, end)
        .split(",")
        .map((alternative) => alternative.replace(GLOB_ESCAPE, "\\$&"))
        .join("|")})`;
      index = end;
    } else source += char.replace(GLOB_ESCAPE, "\\$&");
  }

  return new RegExp(`^${source}$`);
}

/** The files under `root`, sorted, skipping hidden entries (unless asked), `.git` and `node_modules`; a file root is listed alone; null when the root does not exist. */
function listFiles(root: string, hidden: boolean): string[] | null {
  const stats = fs.statSync(root, { throwIfNoEntry: false });
  if (!stats) return null;
  if (stats.isFile()) return [root];
  const found: string[] = [];
  const visit = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const name = entry.name ?? "";
      if (!hidden && name.startsWith(".")) continue;
      const full = path.join(directory, name);
      if (entry.isDirectory()) {
        if (name !== ".git" && name !== "node_modules") visit(full);
      } else found.push(full);
    }
  };
  visit(root);

  return found.sort();
}

interface SearchOptions {
  patterns: string[];
  paths: string[];
  globs: string[];
  flags: Set<string>;
  ignoreCase: boolean;
  after: number;
  before: number;
  maxCount: number;
  filesMode: boolean;
  word: boolean;
  fixed: boolean;
  multiline: boolean;
  /** Whether the command line named a path to search. */
  explicitPaths: boolean;
}

/** Reads ripgrep's command line into search options. A flag that needs a value and has none throws. */
function parseArguments(args: readonly string[]): SearchOptions {
  const options: SearchOptions = {
    patterns: [],
    paths: [],
    globs: [],
    flags: new Set(),
    ignoreCase: false,
    after: 0,
    before: 0,
    maxCount: Infinity,
    filesMode: false,
    word: false,
    fixed: false,
    multiline: false,
    explicitPaths: false,
  };
  for (let index = 0; index < args.length; index++) {
    const arg = args.at(index) ?? "";
    const value = (): string => {
      index++;
      const next = args[index];
      if (next === undefined)
        throw new Error(`rg: the argument '${arg}' requires a value but none was supplied`);

      return next;
    };
    if (arg === "-e" || arg === "--regexp") options.patterns.push(value());
    else if (arg === "-g" || arg === "--glob") options.globs.push(value());
    else if (arg === "-A") options.after = Number(value());
    else if (arg === "-B") options.before = Number(value());
    else if (arg === "-C" || arg === "--context") {
      options.after = Number(value());
      options.before = options.after;
    } else if (arg === "-m" || arg === "--max-count") options.maxCount = Number(value());
    else if (IGNORED_VALUE_FLAGS.has(arg)) value();
    else if (arg === "-i" || arg === "--ignore-case") options.ignoreCase = true;
    else if (arg === "-w" || arg === "--word-regexp") options.word = true;
    else if (arg === "-F" || arg === "--fixed-strings") options.fixed = true;
    else if (arg === "-U" || arg === "--multiline" || arg === "--multiline-dotall")
      options.multiline = true;
    else if (arg === "--files") options.filesMode = true;
    else if (arg === "--") {
      const rest = args.slice(index + 1);
      if (options.patterns.length === 0 && rest.length > 0)
        options.patterns.push(rest.shift() ?? "");
      options.paths.push(...rest);
      break;
    } else if (arg.startsWith("-") && arg.length > 1) {
      for (const char of arg.startsWith("--") ? [arg] : arg.slice(1)) {
        options.flags.add(char.length === 1 ? `-${char}` : char);
      }
      if (/^-[A-Za-z]*i/.test(arg) && !arg.startsWith("--")) options.ignoreCase = true;
    } else if (options.patterns.length === 0 && !options.filesMode) options.patterns.push(arg);
    else options.paths.push(arg);
  }
  options.explicitPaths = options.paths.length > 0;
  if (options.paths.length === 0) options.paths = ["."];

  return options;
}

/** The search expression of the options: every pattern alternated, escaped when fixed, bounded when whole words. */
function buildExpression(options: SearchOptions): RegExp {
  const source = options.patterns
    .map((pattern) => (options.fixed ? pattern.replace(FIXED_ESCAPE, "\\$&") : pattern))
    .join("|");
  const flags = `${options.ignoreCase ? "i" : ""}${options.multiline ? "gs" : "g"}m`;

  return new RegExp(options.word ? `\\b(?:${source})\\b` : source, flags);
}

/** The byte length of a string in UTF-8. */
const byteLength = (text: string): number => new TextEncoder().encode(text).length;

/** The zero-based indexes of the lines a file matches, honouring the match limit; in multiline mode, the line each match starts on. */
function matchingLines(
  text: string,
  lines: readonly string[],
  pattern: Readonly<RegExp>,
  options: SearchOptions,
): Set<number> {
  const hits = new Set<number>();
  const expression = new RegExp(pattern.source, pattern.flags);
  if (options.multiline) {
    for (const match of text.matchAll(expression))
      hits.add(text.slice(0, match.index).split("\n").length - 1);

    return hits;
  }
  let count = 0;
  for (const [index, line] of lines.entries()) {
    expression.lastIndex = 0;
    if (count < options.maxCount && expression.test(line)) {
      hits.add(index);
      count++;
    }
  }

  return hits;
}

/** What a `--json` search of one file contributes: the lines of events, and the number of submatches and of matching lines. */
function jsonEvents(
  shownPath: string,
  text: string,
  lines: readonly string[],
  hits: ReadonlySet<number>,
  pattern: Readonly<RegExp>,
): { events: string[]; matches: number } {
  const expression = new RegExp(pattern.source, pattern.flags);
  let offset = 0;
  const offsets = lines.map((line) => {
    const start = offset;
    offset += byteLength(line) + 1;

    return start;
  });
  const events = [JSON.stringify({ type: "begin", data: { path: { text: shownPath } } })];
  let submatchCount = 0;
  for (const index of [...hits].sort((a, b) => a - b)) {
    const line = lines[index] ?? "";
    const submatches: { match: { text: string }; start: number; end: number }[] = [];
    expression.lastIndex = 0;
    for (let match = expression.exec(line); match !== null; match = expression.exec(line)) {
      if (match[0] === "") {
        expression.lastIndex++;
        continue;
      }
      const start = byteLength(line.slice(0, match.index));
      submatches.push({ match: { text: match[0] }, start, end: start + byteLength(match[0]) });
      if (!expression.global) break;
    }
    submatchCount += submatches.length;
    events.push(
      JSON.stringify({
        type: "match",
        data: {
          path: { text: shownPath },
          lines: { text: `${line}\n` },
          line_number: index + 1,
          absolute_offset: offsets[index],
          submatches,
        },
      }),
    );
  }
  events.push(
    JSON.stringify({
      type: "end",
      data: {
        path: { text: shownPath },
        binary_offset: null,
        stats: {
          elapsed: ZERO_TIME,
          searches: 1,
          searches_with_match: 1,
          bytes_searched: byteLength(text),
          bytes_printed: 0,
          matched_lines: hits.size,
          matches: submatchCount,
        },
      },
    }),
  );

  return { events, matches: hits.size };
}

/** The lines to print for a file with context: each hit with `before` lines ahead and `after` behind, with `--` between groups that do not touch. */
function contextOutput(
  shown: string,
  lines: readonly string[],
  hits: ReadonlySet<number>,
  options: SearchOptions,
  prefixed: Readonly<{ multi: boolean; lineNumbers: boolean }>,
): string {
  const visible = new Set<number>();
  for (const hit of hits) {
    for (let line = hit - options.before; line <= hit + options.after; line++) {
      if (line >= 0 && line < lines.length) visible.add(line);
    }
  }
  let output = "";
  let previous = -2;
  for (const index of [...visible].sort((a, b) => a - b)) {
    if (previous >= 0 && index > previous + 1) output += "--\n";
    const separator = hits.has(index) ? ":" : "-";
    output += `${prefixed.multi ? shown + separator : ""}${prefixed.lineNumbers ? `${String(index + 1)}${separator}` : ""}${lines[index] ?? ""}\n`;
    previous = index;
  }

  return output;
}

/** The files to search as `[absolute, shown]` pairs, after the glob filters; an error message when a path does not exist. */
function collectFiles(
  context: ProgramContext,
  options: SearchOptions,
): { files: [string, string][] } | { error: string } {
  const hidden = options.flags.has("--hidden") || options.flags.has("-.");
  const include = options.globs.filter((glob) => !glob.startsWith("!")).map(globToRe);
  const exclude = options.globs
    .filter((glob) => glob.startsWith("!"))
    .map((glob) => globToRe(glob.slice(1)));
  const files: [string, string][] = [];
  for (const target of options.paths) {
    const listed = listFiles(context.abs(target), hidden);
    if (listed === null)
      return { error: `rg: ${target}: No such file or directory (os error 2)\n` };
    for (const file of listed) {
      const relative = path.relative(context.cwd, file) || file;
      const matches = (glob: Readonly<RegExp>): boolean =>
        glob.test(path.basename(file)) || glob.test(relative);
      if (include.length > 0 && !include.some(matches)) continue;
      if (exclude.some(matches)) continue;
      files.push([file, target.startsWith("/") ? file : relative]);
    }
  }

  return { files };
}

/** Searches the files and writes the results the options ask for; returns the exit status (0 on a match, 1 on none). */
function searchFiles(
  context: ProgramContext,
  options: SearchOptions,
  files: readonly [string, string][],
): number {
  const expression = buildExpression(options);
  const json = options.flags.has("--json");
  const listOnly = options.flags.has("-l") || options.flags.has("--files-with-matches");
  const countOnly = options.flags.has("-c") || options.flags.has("--count");
  const lineNumbers = options.flags.has("-n") || options.flags.has("--line-number");
  const firstPath = options.paths[0] ?? ".";
  const multi = files.length > 1 || fs.statSync(context.abs(firstPath)).isDirectory();
  let any = false;
  let jsonMatches = 0;
  for (const [file, shown] of files) {
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    if (text.includes("\u0000")) continue;
    const lines = text.split("\n");
    if (lines.at(-1) === "") lines.pop();
    const hits = matchingLines(text, lines, expression, options);
    if (hits.size === 0) continue;
    any = true;
    if (json) {
      const shownPath =
        options.paths.length === 1 && options.paths[0] === "."
          ? `./${path.relative(context.cwd, file)}`
          : shown;
      const { events, matches } = jsonEvents(shownPath, text, lines, hits, expression);
      jsonMatches += matches;
      for (const event of events) context.out(`${event}\n`);
    } else if (listOnly) context.out(`${shown}\n`);
    else if (countOnly) context.out(`${multi ? `${shown}:` : ""}${String(hits.size)}\n`);
    else context.out(contextOutput(shown, lines, hits, options, { multi, lineNumbers }));
  }
  if (json) {
    context.out(
      `${JSON.stringify({
        type: "summary",
        data: {
          elapsed_total: ZERO_TIME,
          stats: {
            elapsed: ZERO_TIME,
            searches: files.length,
            searches_with_match: any ? 1 : 0,
            bytes_searched: 0,
            bytes_printed: 0,
            matched_lines: jsonMatches,
            matches: jsonMatches,
          },
        },
      })}\n`,
    );
  }

  return any ? 0 : NO_MATCH;
}

/** Searches standard input, as `rg` and `grep` do at the end of a pipeline: the matching lines, or with `-v` the others, with `-n` numbered, or counted with `-c`. */
function searchInput(context: ProgramContext, options: SearchOptions): number {
  const expression = buildExpression(options);
  const text = context.stdinText();
  const lines = (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
  const invert = options.flags.has("-v");
  const selected: [number, string][] = [];
  for (const [index, line] of lines.entries()) {
    if (text === "") break;
    expression.lastIndex = 0;
    if (expression.test(line) !== invert) selected.push([index, line]);
    if (selected.length >= options.maxCount) break;
  }
  if (options.flags.has("-q")) return selected.length > 0 ? 0 : NO_MATCH;
  if (options.flags.has("-c") || options.flags.has("--count"))
    context.out(`${String(selected.length)}\n`);
  else {
    const numbered = options.flags.has("-n") || options.flags.has("--line-number");
    for (const [index, line] of selected)
      context.out(`${numbered ? `${String(index + 1)}:` : ""}${line}\n`);
  }

  return selected.length > 0 ? 0 : NO_MATCH;
}

/** The `rg` program (also run as `grep`): exits 0 when something matched, 1 when nothing did and 2 on a bad pattern or a missing path. */
export const rg: Program = (context) => {
  const args = context.args;
  if (!args.includes("--version") && (globalThis.__RGLOG ??= []).length < RGLOG_LIMIT) {
    globalThis.__RGLOG.push(
      `rg ${JSON.stringify(args).slice(0, RGLOG_ARGS_LENGTH)} cwd=${context.cwd}`,
    );
  }
  if (args[0] === "--version") {
    context.out("ripgrep 14.1.1 (shim)\n");

    return 0;
  }
  const options = parseArguments(args);
  let collected: ReturnType<typeof collectFiles>;
  if (options.filesMode) {
    collected = collectFiles(context, options);
    if ("error" in collected) {
      context.err(collected.error);

      return ERROR_STATUS;
    }
    for (const [, shown] of collected.files) context.out(`${shown}\n`);

    return collected.files.length > 0 ? 0 : NO_MATCH;
  }
  try {
    buildExpression(options);
  } catch (error) {
    context.err(`regex parse error: ${error instanceof Error ? error.message : String(error)}\n`);

    return ERROR_STATUS;
  }
  if (!options.explicitPaths && context.stdinProvided === true)
    return searchInput(context, options);
  collected = collectFiles(context, options);
  if ("error" in collected) {
    context.err(collected.error);

    return ERROR_STATUS;
  }

  return searchFiles(context, options, collected.files);
};
