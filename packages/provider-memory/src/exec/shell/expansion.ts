/**
 * Word expansion for the shim's shell: brace, tilde, parameter, command and arithmetic expansion, field splitting, pathname expansion and quote removal, in the order bash applies them.
 */
import path from "path-browserify";
import * as fs from "../fs-port.ts";
import { hasGlob, matchesPattern, patternSource } from "./pattern.ts";
import { skipBackticked, skipBraced, skipParenthesised } from "./parser.ts";

/** A shell variable: a scalar, or an indexed or associative array held as a map from subscript to value. */
export interface Variable {
  value: string;
  array: Map<string, string> | undefined;
  assoc: boolean;
  exported: boolean;
  readonly: boolean;
  integer: boolean;
}

/** What expansion needs from the shell that owns the word. */
export interface ExpansionHost {
  lookup: (name: string) => Variable | undefined;
  assign: (name: string, value: string) => void;
  positional: () => string[];
  scriptName: () => string;
  status: () => number;
  substitute: (script: string) => string;
  arithmetic: (expression: string) => number;
  cwd: () => string;
  option: (name: "noglob" | "nounset") => boolean;
}

/** The error of an expansion that must stop the command: `${x:?}` on an unset variable, or `-u` on one. */
export class ExpansionError extends Error {}

/** One word being built: its value, the same value as a glob pattern (quoted characters escaped), and whether quotes made it exist even when empty. */
interface Field {
  text: string;
  pattern: string;
  forced: boolean;
}

/** The expansion of one parameter reference: its words, and whether it came from `@` (separate fields when quoted) or `*`. */
interface Parameter {
  words: string[];
  multiple: "at" | "star" | undefined;
}

const DEFAULT_IFS = " \t\n";
const SPECIAL_PARAMETERS = new Set(["@", "*", "#", "?", "$", "!", "-", "0", "_"]);
const NAME = /^[A-Za-z_][A-Za-z0-9_]*/;

/** The escape of characters that a glob pattern would read as special. */
function escapeGlob(text: string): string {
  return text.replace(/[\\*?[\]]/g, "\\$&");
}

/** The values of an array in subscript order. */
export function arrayValues(variable: Variable | undefined): string[] {
  if (variable === undefined) return [];
  if (variable.array === undefined)
    return variable.value === "" && !variable.exported ? [variable.value] : [variable.value];
  if (variable.assoc) return [...variable.array.values()];

  return [...variable.array.entries()]
    .sort(([left], [right]) => Number(left) - Number(right))
    .map(([, value]) => value);
}

/** The subscripts of an array in order. */
export function arrayKeys(variable: Variable | undefined): string[] {
  if (variable === undefined) return [];
  if (variable.array === undefined) return variable.value === "" ? [] : ["0"];
  if (variable.assoc) return [...variable.array.keys()];

  return [...variable.array.keys()].sort((left, right) => Number(left) - Number(right));
}

/** The text a `$'...'` string stands for. */
export function decodeAnsiC(text: string): string {
  return text.replace(
    /\\(?:([abefnrtv\\'"?])|x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|([0-7]{1,3}))/g,
    (
      _match,
      simple: string | undefined,
      hex: string | undefined,
      unicode: string | undefined,
      octal: string | undefined,
    ) => {
      if (simple !== undefined) {
        return (
          { a: "\u0007", b: "\b", e: "\u001b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" }[
            simple
          ] ?? simple
        );
      }
      if (hex !== undefined) return String.fromCharCode(Number.parseInt(hex, 16));
      if (unicode !== undefined) return String.fromCharCode(Number.parseInt(unicode, 16));

      return String.fromCharCode(Number.parseInt(octal ?? "0", 8));
    },
  );
}

/** The alternatives of the first brace expression in `word` (`a{b,c}d`, `{1..3}`, `{a..c}`), expanded recursively; the word itself when it has none. */
export function expandBraces(word: string): string[] {
  let index = 0;
  while (index < word.length) {
    const char = word.charAt(index);
    if (char === "\\") index += 2;
    else if (char === "'") {
      const end = word.indexOf("'", index + 1);
      index = end < 0 ? word.length : end + 1;
    } else if (char === '"') {
      index++;
      while (index < word.length && word.charAt(index) !== '"')
        index += word.charAt(index) === "\\" ? 2 : 1;
      index++;
    } else if (char === "$" && word.charAt(index + 1) === "{") index = skipBraced(word, index + 2);
    else if (char === "$" && word.charAt(index + 1) === "(")
      index = skipParenthesised(word, index + 2);
    else if (char === "{") {
      const close = matchingBrace(word, index);
      if (close > 0) {
        const alternatives = braceAlternatives(word.slice(index + 1, close));
        if (alternatives !== undefined) {
          const prefix = word.slice(0, index);
          const suffix = word.slice(close + 1);

          return alternatives.flatMap((alternative) =>
            expandBraces(`${prefix}${alternative}${suffix}`),
          );
        }
      }
      index++;
    } else index++;
  }

  return [word];
}

/** The index of the `}` that closes the `{` at `start`, or -1. */
function matchingBrace(word: string, start: number): number {
  let depth = 0;
  for (let index = start; index < word.length; index++) {
    const char = word.charAt(index);
    if (char === "\\") index++;
    else if (char === "{") depth++;
    else if (char === "}" && --depth === 0) return index;
  }

  return -1;
}

/** The items a brace body stands for: comma-separated parts, or a sequence; undefined when it is neither. */
function braceAlternatives(body: string): string[] | undefined {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (let index = 0; index < body.length; index++) {
    const char = body.charAt(index);
    if (char === "\\") {
      current += char + body.charAt(index + 1);
      index++;
    } else if (char === "{") {
      depth++;
      current += char;
    } else if (char === "}") {
      depth--;
      current += char;
    } else if (char === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else current += char;
  }
  parts.push(current);
  if (parts.length > 1) return parts;
  const sequence = /^(-?[0-9]+)\.\.(-?[0-9]+)(?:\.\.(-?[0-9]+))?$/.exec(body);
  if (sequence !== null) {
    const from = Number(sequence[1]);
    const to = Number(sequence[2]);
    const step = Math.max(1, Math.abs(Number(sequence[3] ?? 1)));
    const width =
      /^-?0[0-9]/.test(sequence[1] ?? "") || /^-?0[0-9]/.test(sequence[2] ?? "")
        ? Math.max((sequence[1] ?? "").length, (sequence[2] ?? "").length)
        : 0;
    const items: string[] = [];
    for (
      let value = from;
      from <= to ? value <= to : value >= to;
      value += from <= to ? step : -step
    ) {
      items.push(String(value).padStart(width, "0"));
    }

    return items;
  }
  const letters = /^([A-Za-z])\.\.([A-Za-z])$/.exec(body);
  if (letters !== null) {
    const from = (letters[1] ?? "a").charCodeAt(0);
    const to = (letters[2] ?? "a").charCodeAt(0);
    const items: string[] = [];
    for (let code = from; from <= to ? code <= to : code >= to; code += from <= to ? 1 : -1) {
      items.push(String.fromCharCode(code));
    }

    return items;
  }

  return undefined;
}

/** Expands the words of a command for a shell. */
export class Expander {
  private readonly host: ExpansionHost;

  constructor(host: Readonly<ExpansionHost>) {
    this.host = host;
  }

  /** The fields a word expands to, with every stage applied. */
  fields(raw: string): string[] {
    const result: string[] = [];
    for (const alternative of expandBraces(raw)) {
      for (const field of this.walk(alternative, "fields")) {
        if (hasGlob(field.pattern) && !this.host.option("noglob")) {
          const matches = this.glob(field.pattern);
          if (matches.length > 0) {
            result.push(...matches);
            continue;
          }
        }
        result.push(field.text);
      }
    }

    return result;
  }

  /** The single string a word expands to, with no splitting or pathname expansion (assignments, redirection targets). */
  string(raw: string): string {
    return this.walk(raw, "string")
      .map((field) => field.text)
      .join("");
  }

  /** A word as a glob pattern: quoted characters are escaped, so only the unquoted `*`, `?` and `[` match. */
  pattern(raw: string): string {
    return this.walk(raw, "string")
      .map((field) => field.pattern)
      .join("");
  }

  /** The text of a here-document body: parameters, substitutions and arithmetic expand; quotes are literal. */
  heredoc(body: string): string {
    return this.walk(body, "heredoc")
      .map((field) => field.text)
      .join("");
  }

  private ifs(): string {
    return this.host.lookup("IFS")?.value ?? DEFAULT_IFS;
  }

  private walk(raw: string, mode: "fields" | "string" | "heredoc"): Field[] {
    const fields: Field[] = [];
    let current: Field = { text: "", pattern: "", forced: false };
    const end = (): void => {
      fields.push(current);
      current = { text: "", pattern: "", forced: false };
    };
    const literal = (text: string, quoted: boolean): void => {
      current.text += text;
      current.pattern += quoted ? escapeGlob(text) : text;
      if (quoted) current.forced = true;
    };
    const unquoted = (text: string): void => {
      if (mode !== "fields") {
        literal(text, false);

        return;
      }
      const ifs = this.ifs();
      if (ifs === "") {
        literal(text, false);

        return;
      }
      for (const char of text) {
        if (!ifs.includes(char)) {
          current.text += char;
          current.pattern += char;
        } else if (/\s/.test(char)) {
          if (current.text !== "" || current.forced) end();
        } else end();
      }
    };
    const emit = (parameter: Parameter, quoted: boolean): void => {
      if (!quoted) {
        if (mode === "fields") {
          for (const [position, word] of parameter.words.entries()) {
            if (position > 0) unquoted(parameter.multiple === undefined ? "" : " ");
            unquoted(word);
          }
        } else literal(parameter.words.join(parameter.multiple === undefined ? "" : " "), false);

        return;
      }
      if (parameter.multiple === "at" && mode === "fields") {
        for (const [position, word] of parameter.words.entries()) {
          if (position > 0) end();
          literal(word, true);
        }
        if (
          parameter.words.length === 0 &&
          (current.text !== "" || current.forced || fields.length > 0)
        ) {
          current.forced = current.forced || current.text !== "";
        }

        return;
      }
      const joiner =
        parameter.multiple === "star"
          ? this.ifs().charAt(0) || (this.ifs() === "" ? "" : " ")
          : parameter.multiple === "at"
            ? " "
            : "";
      literal(parameter.words.join(joiner), true);
    };
    const doubleQuoted = (start: number): number => {
      let index = start;
      current.forced = true;
      while (index < raw.length && raw.charAt(index) !== '"') {
        const char = raw.charAt(index);
        if (char === "\\" && '$`"\\\n'.includes(raw.charAt(index + 1))) {
          if (raw.charAt(index + 1) !== "\n") literal(raw.charAt(index + 1), true);
          index += 2;
        } else if (char === "$") index = this.dollar(raw, index, true, literal, emit);
        else if (char === "`") {
          const close = skipBackticked(raw, index + 1);
          literal(
            this.host
              .substitute(raw.slice(index + 1, close - 1).replace(/\\([$`\\])/g, "$1"))
              .replace(/\n+$/, ""),
            true,
          );
          index = close;
        } else {
          literal(char, true);
          index++;
        }
      }

      return index + 1;
    };
    let index = 0;
    if (mode !== "heredoc" && raw.startsWith("~") && (raw.length === 1 || raw.charAt(1) === "/")) {
      literal(this.host.lookup("HOME")?.value ?? "/", true);
      index = 1;
    }
    while (index < raw.length) {
      const char = raw.charAt(index);
      if (mode === "heredoc") {
        if (char === "\\" && "$`\\\n".includes(raw.charAt(index + 1))) {
          if (raw.charAt(index + 1) !== "\n") literal(raw.charAt(index + 1), true);
          index += 2;
        } else if (char === "$") index = this.dollar(raw, index, true, literal, emit);
        else if (char === "`") {
          const close = skipBackticked(raw, index + 1);
          literal(this.host.substitute(raw.slice(index + 1, close - 1)).replace(/\n+$/, ""), true);
          index = close;
        } else {
          literal(char, true);
          index++;
        }
      } else if (char === "\\") {
        if (raw.charAt(index + 1) !== "\n") literal(raw.charAt(index + 1), true);
        index += 2;
      } else if (char === "'") {
        const close = raw.indexOf("'", index + 1);
        literal(raw.slice(index + 1, close < 0 ? raw.length : close), true);
        index = close < 0 ? raw.length : close + 1;
      } else if (char === '"') index = doubleQuoted(index + 1);
      else if (char === "$" && raw.charAt(index + 1) === "'") {
        let close = index + 2;
        while (close < raw.length && raw.charAt(close) !== "'")
          close += raw.charAt(close) === "\\" ? 2 : 1;
        literal(decodeAnsiC(raw.slice(index + 2, close)), true);
        index = close + 1;
      } else if (char === "$") index = this.dollar(raw, index, false, literal, emit);
      else if (char === "`") {
        const close = skipBackticked(raw, index + 1);
        unquoted(
          this.host
            .substitute(raw.slice(index + 1, close - 1).replace(/\\([$`\\])/g, "$1"))
            .replace(/\n+$/, ""),
        );
        index = close;
      } else {
        literal(char, false);
        index++;
      }
    }
    if (current.text !== "" || current.forced || fields.length === 0) fields.push(current);

    return mode === "fields" ? fields.filter((field) => field.text !== "" || field.forced) : fields;
  }

  /** Handles a `$` at `index`, emitting its expansion, and returns the index after it. */
  private dollar(
    raw: string,
    index: number,
    quoted: boolean,
    literal: (text: string, quoted: boolean) => void,
    emit: (parameter: Parameter, quoted: boolean) => void,
  ): number {
    const next = raw.charAt(index + 1);
    if (next === "(" && raw.charAt(index + 2) === "(") {
      const close = skipParenthesised(raw, index + 2);
      const expression = raw.slice(index + 3, close - 2);
      emit(
        { words: [String(this.host.arithmetic(this.string(expression)))], multiple: undefined },
        quoted,
      );

      return close;
    }
    if (next === "(") {
      const close = skipParenthesised(raw, index + 2);
      emit(
        {
          words: [this.host.substitute(raw.slice(index + 2, close - 1)).replace(/\n+$/, "")],
          multiple: undefined,
        },
        quoted,
      );

      return close;
    }
    if (next === "{") {
      const close = skipBraced(raw, index + 2);

      emit(this.braced(raw.slice(index + 2, close - 1), quoted), quoted);

      return close;
    }
    const name =
      NAME.exec(raw.slice(index + 1))?.[0] ??
      /^[0-9]/.exec(raw.slice(index + 1))?.[0] ??
      (SPECIAL_PARAMETERS.has(next) ? next : undefined);
    if (name === undefined) {
      literal("$", quoted);

      return index + 1;
    }
    emit(this.parameter(name, undefined), quoted);

    return index + 1 + name.length;
  }

  /** The value of the parameter `name`, with an optional subscript. */
  private parameter(name: string, subscript: string | undefined): Parameter {
    if (subscript === "@" || subscript === "*") {
      const variable = this.host.lookup(name);

      return {
        words: arrayValues(variable).filter(() => variable !== undefined),
        multiple: subscript === "@" ? "at" : "star",
      };
    }
    if (name === "@" || name === "*") {
      return { words: this.host.positional(), multiple: name === "@" ? "at" : "star" };
    }
    const single = (value: string | undefined): Parameter => {
      if (value === undefined && this.host.option("nounset"))
        throw new ExpansionError(`${name}: unbound variable`);

      return { words: [value ?? ""], multiple: undefined };
    };
    switch (name) {
      case "?":
        return single(String(this.host.status()));
      case "$":
        return single("1");
      case "#":
        return single(String(this.host.positional().length));
      case "0":
        return single(this.host.scriptName());
      case "-":
        return single("");
      case "!":
        return single("");
      case "_":
        return single("");
      default:
    }
    if (/^[0-9]+$/.test(name)) return single(this.host.positional()[Number(name) - 1]);
    const variable = this.host.lookup(name);
    if (variable === undefined) return single(undefined);
    if (subscript === undefined) {
      return single(
        variable.array === undefined
          ? variable.value
          : (variable.array.get("0") ?? (variable.assoc ? undefined : "")),
      );
    }
    if (variable.array === undefined)
      return single(this.host.arithmetic(subscript) === 0 ? variable.value : undefined);
    const key = variable.assoc
      ? this.string(subscript)
      : String(this.host.arithmetic(this.string(subscript)));

    return single(variable.array.get(key));
  }

  /** Whether the parameter is set: for the `:-` and `-` families. */
  private isSet(name: string, subscript: string | undefined): boolean {
    if (name === "@" || name === "*") return this.host.positional().length > 0;
    if (/^[1-9][0-9]*$/.test(name)) return this.host.positional().length >= Number(name);
    if (/^[0?#$!_-]$/.test(name)) return true;
    const variable = this.host.lookup(name);
    if (variable === undefined) return false;
    if (subscript === undefined || variable.array === undefined) return true;
    if (subscript === "@" || subscript === "*") return variable.array.size > 0;
    const key = variable.assoc
      ? this.string(subscript)
      : String(this.host.arithmetic(this.string(subscript)));

    return variable.array.has(key);
  }

  private braced(body: string, quoted: boolean): Parameter {
    if (body.startsWith("#") && body.length > 1 && !/^#[#%:/^,-]/.test(body)) {
      const target = this.reference(body.slice(1));
      const words = this.parameter(target.name, target.subscript);

      return {
        words: [
          String(
            target.subscript === "@" ||
              target.subscript === "*" ||
              target.name === "@" ||
              target.name === "*"
              ? words.words.length
              : (words.words[0] ?? "").length,
          ),
        ],
        multiple: undefined,
      };
    }
    if (body.startsWith("!")) {
      const target = this.reference(body.slice(1));
      if (target.subscript === "@" || target.subscript === "*") {
        return { words: arrayKeys(this.host.lookup(target.name)), multiple: "at" };
      }
      const indirect = this.parameter(target.name, target.subscript).words[0] ?? "";
      const inner = this.reference(indirect);

      return this.parameter(inner.name, inner.subscript);
    }
    const reference = this.reference(body);
    const rest = body.slice(reference.length);
    const set = this.isSet(reference.name, reference.subscript);
    const value = set
      ? this.parameter(reference.name, reference.subscript)
      : { words: [], multiple: undefined };
    const text = value.words.join(value.multiple === "at" ? " " : "");
    if (rest === "") {
      if (!set) return this.parameter(reference.name, reference.subscript);

      return value;
    }
    const operator =
      /^(:-|:=|:\?|:\+|-|=|\?|\+|##|#|%%|%|\/\/|\/#|\/%|\/|\^\^|\^|,,|,|:|@)/.exec(rest)?.[0] ?? "";
    const operand = rest.slice(operator.length);
    const empty = !set || (operator.startsWith(":") && text === "" && value.words.length <= 1);
    switch (operator) {
      case ":-":
      case "-":
        return empty ? this.operand(operand, quoted) : value;
      case ":=":
      case "=": {
        if (!empty) return value;
        const assigned = this.string(operand);
        this.host.assign(
          reference.subscript === undefined
            ? reference.name
            : `${reference.name}[${reference.subscript}]`,
          assigned,
        );

        return { words: [assigned], multiple: undefined };
      }
      case ":?":
      case "?":
        if (!empty) return value;
        throw new ExpansionError(
          `${reference.name}: ${operand === "" ? "parameter null or not set" : this.string(operand)}`,
        );
      case ":+":
      case "+":
        return empty ? { words: [""], multiple: undefined } : this.operand(operand, quoted);
      case "#":
      case "##":
      case "%":
      case "%%":
        return this.each(value, (word) => this.trim(word, this.pattern(operand), operator));
      case "/":
      case "//":
      case "/#":
      case "/%":
        return this.each(value, (word) => this.replace(word, operand, operator));
      case "^":
      case "^^":
      case ",":
      case ",,":
        return this.each(value, (word) => {
          const upper = operator.startsWith("^");
          if (operator.length === 2) return upper ? word.toUpperCase() : word.toLowerCase();

          return (
            (upper ? word.charAt(0).toUpperCase() : word.charAt(0).toLowerCase()) + word.slice(1)
          );
        });
      case ":": {
        const [offsetText, lengthText] = splitSubstring(operand);
        const offset = this.host.arithmetic(this.string(offsetText));
        const length =
          lengthText === undefined ? undefined : this.host.arithmetic(this.string(lengthText));
        if (value.multiple !== undefined) {
          const start = offset < 0 ? Math.max(0, value.words.length + offset) : offset;

          return {
            words: value.words.slice(start, length === undefined ? undefined : start + length),
            multiple: value.multiple,
          };
        }
        const start = offset < 0 ? Math.max(0, text.length + offset) : offset;

        return {
          words: [
            text.slice(
              start,
              length === undefined ? undefined : length < 0 ? text.length + length : start + length,
            ),
          ],
          multiple: undefined,
        };
      }
      case "@":
        return this.each(value, (word) =>
          operand === "Q"
            ? `'${word.replace(/'/g, "'\\''")}'`
            : operand === "U"
              ? word.toUpperCase()
              : operand === "L"
                ? word.toLowerCase()
                : word,
        );
      default:
        throw new ExpansionError(`\${${body}}: bad substitution`);
    }
  }

  private each(value: Parameter, change: (word: string) => string): Parameter {
    return { words: value.words.map(change), multiple: value.multiple };
  }

  private operand(raw: string, quoted: boolean): Parameter {
    if (quoted) {
      return {
        words: [
          this.walk(`"${raw.replace(/"/g, '\\"')}"`, "string")
            .map((field) => field.text)
            .join(""),
        ],
        multiple: undefined,
      };
    }

    return { words: [this.string(raw)], multiple: undefined };
  }

  /** The name and subscript at the start of a `${...}` body, and the length of the text they take. */
  private reference(body: string): { name: string; subscript: string | undefined; length: number } {
    const match = /^([A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*#?$!_-])(?:\[([^\]]*)\])?/.exec(body);
    if (match === null) throw new ExpansionError(`\${${body}}: bad substitution`);

    return { name: match[1] ?? "", subscript: match[2], length: match[0].length };
  }

  private trim(word: string, pattern: string, operator: string): string {
    const longest = operator.length === 2;
    if (operator.startsWith("#")) {
      const range = longest
        ? [
            ...Array.from({ length: word.length }, (_unused, position) => position),
            word.length,
          ].reverse()
        : [...Array.from({ length: word.length }, (_unused, position) => position), word.length];
      for (const length of range)
        if (matchesPattern(word.slice(0, length), pattern)) return word.slice(length);

      return word;
    }
    const range = longest
      ? [...Array.from({ length: word.length }, (_unused, position) => position), word.length]
      : [
          ...Array.from({ length: word.length }, (_unused, position) => position),
          word.length,
        ].reverse();
    for (const start of range)
      if (matchesPattern(word.slice(start), pattern)) return word.slice(0, start);

    return word;
  }

  private replace(word: string, operand: string, operator: string): string {
    const slash = operand.search(/(?<!\\)\//);
    const patternRaw = slash < 0 ? operand : operand.slice(0, slash);
    const replacement = slash < 0 ? "" : this.string(operand.slice(slash + 1));
    const source = patternSource(this.pattern(patternRaw));
    if (operator === "/#") return word.replace(new RegExp(`^${source}`, "s"), () => replacement);
    if (operator === "/%") return word.replace(new RegExp(`${source}$`, "s"), () => replacement);

    return word.replace(
      new RegExp(source.replace(/^$/, "(?!)"), operator === "//" ? "gs" : "s"),
      () => replacement,
    );
  }

  /** The names that match a glob pattern, sorted, as paths in the form the pattern was written. */
  private glob(pattern: string): string[] {
    const absolute = pattern.startsWith("/");
    const segments = pattern
      .split(/(?<!\\)\//)
      .filter((segment, position) => segment !== "" || (position === 0 && false));
    let bases: string[] = [absolute ? "/" : ""];
    for (const [position, segment] of segments.entries()) {
      const last = position === segments.length - 1;
      const next: string[] = [];
      for (const base of bases) {
        const directory = path.resolve(
          base === ""
            ? this.host.cwd()
            : path.isAbsolute(base)
              ? base
              : path.join(this.host.cwd(), base),
        );
        if (!hasGlob(segment)) {
          const name = segment.replace(/\\(.)/g, "$1");
          const joined = base === "" ? name : base === "/" ? `/${name}` : `${base}/${name}`;
          if (fs.existsSync(path.resolve(directory, name))) next.push(joined);
          continue;
        }
        let names: string[];
        try {
          names = fs.readdirSync(directory);
        } catch {
          continue;
        }
        const expression = new RegExp(`^${patternSource(segment, { slashes: true })}$`, "s");
        for (const name of names.sort()) {
          if (name.startsWith(".") && !segment.startsWith(".")) continue;
          if (!expression.test(name)) continue;
          const joined = base === "" ? name : base === "/" ? `/${name}` : `${base}/${name}`;
          if (last || fs.statSync(path.join(directory, name)).isDirectory()) next.push(joined);
        }
      }
      bases = next;
    }
    const trailing = pattern.endsWith("/");

    return bases.map((base) => (trailing ? `${base}/` : base));
  }
}

/** Splits the operand of `${v:offset:length}` at its top-level colon. */
function splitSubstring(operand: string): [string, string | undefined] {
  let depth = 0;
  for (let index = 0; index < operand.length; index++) {
    const char = operand.charAt(index);
    if (char === "(" || char === "{") depth++;
    else if (char === ")" || char === "}") depth--;
    else if (char === ":" && depth === 0 && operand.charAt(index - 1) !== "?") {
      return [operand.slice(0, index), operand.slice(index + 1)];
    }
  }

  return [operand, undefined];
}
