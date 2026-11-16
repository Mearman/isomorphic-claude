/**
 * `awk` for the shim shell: patterns (BEGIN, END, expressions, ranges), the statements `print`, `printf`, `if`, `while`, `do`, `for`, `for in`, `delete`, `next`, `exit`, `break`, `continue` and `return`, user functions, associative arrays, regular expression matching and the common built-in functions. It follows gawk where POSIX leaves a choice. `getline`, pipes and `system` are not provided and report an error.
 */
import * as fs from "../fs.ts";
import { formatPrintf } from "./shell/printf.ts";
import type { Program, ProgramContext } from "./types.ts";

const SYNTAX_STATUS = 2;
const DEFAULT_FS = " ";

/** A field or input-derived string that compares as a number when it looks like one. */
class Numeric {
  readonly text: string;

  readonly uninitialised: boolean;

  constructor(text: string, uninitialised = false) {
    this.text = text;
    this.uninitialised = uninitialised;
  }
}

type Value = number | string | Numeric;
type Cell = Value | Map<string, Value>;

const UNINITIALISED = new Numeric("", true);
const NUMBER_PATTERN = /^\s*[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?\s*$/;

class AwkError extends Error {}
class NextSignal extends Error {}
class BreakSignal extends Error {}
class ContinueSignal extends Error {}
class ExitSignal extends Error {
  readonly status: number | undefined;

  constructor(status: number | undefined) {
    super("exit");
    this.status = status;
  }
}
class ReturnSignal extends Error {
  readonly value: Value;

  constructor(value: Value) {
    super("return");
    this.value = value;
  }
}

function formatNumber(value: number): string {
  if (Number.isInteger(value)) return String(value);
  if (!Number.isFinite(value)) return Number.isNaN(value) ? "nan" : value > 0 ? "inf" : "-inf";
  const text = value.toPrecision(6);

  return text.includes("e")
    ? text.replace(/\.?0+e/, "e").replace(/e([-+])(\d)$/, "e$10$2")
    : text.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
}

function toStr(value: Value): string {
  if (typeof value === "number") return formatNumber(value);

  return typeof value === "string" ? value : value.text;
}

function toNum(value: Value): number {
  if (typeof value === "number") return value;
  const text = typeof value === "string" ? value : value.text;
  const match = /^\s*[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?/.exec(text);

  return match === null ? 0 : Number(match[0]);
}

function numeric(value: Value): boolean {
  if (typeof value === "number") return true;
  if (typeof value === "string") return false;

  return value.uninitialised || NUMBER_PATTERN.test(value.text);
}

function truthy(value: Value): boolean {
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") return value !== "";

  return numeric(value) && !value.uninitialised ? toNum(value) !== 0 : toStr(value) !== "";
}

function compare(left: Value, right: Value): number {
  if (numeric(left) && numeric(right)) return Math.sign(toNum(left) - toNum(right));
  const a = toStr(left);
  const b = toStr(right);

  return a < b ? -1 : a > b ? 1 : 0;
}

const CLASSES: Record<string, string> = {
  alpha: "a-zA-Z",
  digit: "0-9",
  alnum: "a-zA-Z0-9",
  upper: "A-Z",
  lower: "a-z",
  space: " \\t\\n\\r\\f\\v",
  blank: " \\t",
  punct: "!-\\/:-@\\[-`{-~",
  xdigit: "0-9A-Fa-f",
};

/** An awk (POSIX ERE) expression as the JavaScript expression of the same meaning. */
function toRegExp(source: string, flags = ""): RegExp {
  const converted = source.replace(/\[:(\w+):\]/g, (whole, name: string) => CLASSES[name] ?? whole);

  return new RegExp(converted, flags);
}

const STATEMENT_WORDS = new Set([
  "in",
  "print",
  "printf",
  "else",
  "if",
  "while",
  "do",
  "for",
  "next",
  "exit",
  "return",
  "delete",
  "break",
  "continue",
  "function",
]);

// ----- tokens -----

interface Token {
  readonly kind: "num" | "str" | "re" | "name" | "call" | "op" | "nl" | "eof";
  readonly text: string;
}

const OPERATORS = [
  "**=",
  "&&",
  "||",
  "==",
  "!=",
  "<=",
  ">=",
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "^=",
  "**",
  "++",
  "--",
  "!~",
  ">>",
];

const STRING_ESCAPES: Record<string, string> = {
  n: "\n",
  t: "\t",
  r: "\r",
  "\\": "\\",
  '"': '"',
  "/": "/",
  a: "\u0007",
  b: "\b",
  f: "\f",
  v: "\v",
};

function readString(source: string, start: number): [string, number] {
  let index = start + 1;
  let text = "";
  while (index < source.length && source[index] !== '"') {
    if (source[index] === "\\") {
      const next = source[index + 1] ?? "";
      text += STRING_ESCAPES[next] ?? `\\${next}`;
      index += 2;
    } else {
      text += source[index] ?? "";
      index++;
    }
  }
  if (index >= source.length) throw new AwkError("non-terminated string");

  return [text, index + 1];
}

function readRegex(source: string, start: number): [string, number] {
  let index = start + 1;
  let text = "";
  let bracket = false;
  while (index < source.length && (source[index] !== "/" || bracket)) {
    const character = source[index] ?? "";
    if (character === "\\" && source[index + 1] === "/") {
      text += "/";
      index += 2;
      continue;
    }
    if (character === "[") bracket = true;
    if (character === "]") bracket = false;
    if (character === "\\") {
      text += character + (source[index + 1] ?? "");
      index += 2;
      continue;
    }
    text += character;
    index++;
  }
  if (index >= source.length) throw new AwkError("non-terminated regular expression");

  return [text, index + 1];
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  const operandBefore = (): boolean => {
    const last = tokens[tokens.length - 1];

    return (
      last !== undefined &&
      !(last.kind === "name" && ["print", "printf", "return", "in"].includes(last.text)) &&
      (["num", "str", "name", "re"].includes(last.kind) ||
        [")", "]", "$", "++", "--"].includes(last.text))
    );
  };
  while (index < source.length) {
    const character = source[index] ?? "";
    if (character === "\\" && source[index + 1] === "\n") {
      index += 2;
    } else if (character === "\n") {
      tokens.push({ kind: "nl", text: "\n" });
      index++;
    } else if (/[ \t\r]/.test(character)) {
      index++;
    } else if (character === "#") {
      while (index < source.length && source[index] !== "\n") index++;
    } else if (character === '"') {
      const [text, next] = readString(source, index);
      tokens.push({ kind: "str", text });
      index = next;
    } else if (
      /[\d.]/.test(character) &&
      /^(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?/.test(source.slice(index))
    ) {
      const match = /^(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?/.exec(source.slice(index));
      tokens.push({ kind: "num", text: match?.[0] ?? "0" });
      index += match?.[0].length ?? 1;
    } else if (/[A-Za-z_]/.test(character)) {
      const match = /^[A-Za-z_]\w*/.exec(source.slice(index));
      const name = match?.[0] ?? "";
      index += name.length;
      tokens.push({
        kind: source[index] === "(" && !STATEMENT_WORDS.has(name) ? "call" : "name",
        text: name,
      });
    } else if (character === "/" && !operandBefore()) {
      const [text, next] = readRegex(source, index);
      tokens.push({ kind: "re", text });
      index = next;
    } else {
      const operator =
        OPERATORS.find((candidate) => source.startsWith(candidate, index)) ?? character;
      tokens.push({
        kind: "op",
        text: operator === "**" ? "^" : operator === "**=" ? "^=" : operator,
      });
      index += operator.length;
    }
  }
  tokens.push({ kind: "eof", text: "" });

  return tokens;
}

// ----- runtime -----

interface Frame {
  readonly cells: Map<string, Cell>;
}

class Runtime {
  readonly globals = new Map<string, Cell>();

  readonly frames: Frame[] = [];

  record = "";

  fields: string[] = [];

  nr = 0;

  fnr = 0;

  filename = "";

  rstart = 0;

  rlength = -1;

  output = "";

  readonly context: ProgramContext;

  readonly functions = new Map<string, { params: string[]; body: Statement }>();

  constructor(context: ProgramContext) {
    this.context = context;
    this.globals.set("FS", DEFAULT_FS);
    this.globals.set("OFS", " ");
    this.globals.set("ORS", "\n");
    this.globals.set("SUBSEP", "\u001c");
  }

  special(name: string): string {
    const cell = this.globals.get(name);

    return cell === undefined || cell instanceof Map ? "" : toStr(cell);
  }

  setRecord(text: string): void {
    this.record = text;
    const separator = this.special("FS");
    if (text === "") this.fields = [];
    else if (separator === " ") this.fields = text.split(/[ \t\n]+/).filter((part) => part !== "");
    else if (separator.length === 1 && separator !== "\\") this.fields = text.split(separator);
    else this.fields = text.split(toRegExp(separator));
  }

  getField(index: number): Value {
    if (index === 0) return new Numeric(this.record);
    const text = this.fields[index - 1];

    return text === undefined ? UNINITIALISED : new Numeric(text);
  }

  setField(index: number, value: string): void {
    if (index === 0) {
      this.setRecord(value);

      return;
    }
    while (this.fields.length < index) this.fields.push("");
    this.fields[index - 1] = value;
    this.record = this.fields.join(this.special("OFS"));
  }

  lookup(name: string): Cell | undefined {
    const frame = this.frames[this.frames.length - 1];

    return frame?.cells.has(name) === true ? frame.cells.get(name) : this.globals.get(name);
  }

  store(name: string, cell: Cell): void {
    const frame = this.frames[this.frames.length - 1];
    if (frame?.cells.has(name) === true) frame.cells.set(name, cell);
    else this.globals.set(name, cell);
  }

  array(name: string): Map<string, Value> {
    const existing = this.lookup(name);
    if (existing instanceof Map) return existing;
    const created = new Map<string, Value>();
    this.store(name, created);

    return created;
  }

  variable(name: string): Value {
    if (name === "NF") return this.fields.length;
    if (name === "NR") return this.nr;
    if (name === "FNR") return this.fnr;
    if (name === "FILENAME") return this.filename;
    if (name === "RSTART") return this.rstart;
    if (name === "RLENGTH") return this.rlength;
    const cell = this.lookup(name);

    return cell === undefined || cell instanceof Map ? UNINITIALISED : cell;
  }

  assign(name: string, value: Value): void {
    if (name === "NF") {
      const count = Math.max(0, Math.trunc(toNum(value)));
      while (this.fields.length < count) this.fields.push("");
      this.fields.length = count;
      this.record = this.fields.join(this.special("OFS"));

      return;
    }
    if (name === "NR") this.nr = toNum(value);
    else this.store(name, value);
  }

  write(text: string, target: { mode: string; path: string } | undefined): void {
    if (target === undefined || target.path === "/dev/stdout") this.context.out(text);
    else if (target.path === "/dev/stderr") this.context.err(text);
    else if (target.mode === ">>") fs.appendFileSync(this.context.abs(target.path), text);
    else {
      const resolved = this.context.abs(target.path);
      fs.writeFileSync(
        resolved,
        this.truncated.has(resolved) ? fs.readFileSync(resolved, "utf8") + text : text,
      );
      this.truncated.add(resolved);
    }
  }

  readonly truncated = new Set<string>();

  /** The range rules whose start pattern has matched and whose end pattern has not. */
  readonly openRanges = new Set<Rule>();

  recordMatch(found: RegExpExecArray | null): void {
    this.rstart = found === null ? 0 : found.index + 1;
    this.rlength = found === null ? -1 : found[0].length;
  }

  startFile(name: string): void {
    this.filename = name;
    this.fnr = 0;
  }

  advance(line: string): void {
    this.nr++;
    this.fnr++;
    this.setRecord(line);
  }
}

type Expression = (runtime: Runtime) => Value;
type Statement = (runtime: Runtime) => void;

interface Node {
  readonly evaluate: Expression;
  /** Set when the node is a bare variable, which a function or split may fill as an array. */
  readonly arrayName?: string;
  /** Set when the node is a regular expression literal, whose source a matching function wants rather than its match against the record. */
  readonly regex?: string;
  readonly assign?: (runtime: Runtime, value: Value) => void;
}

interface Rule {
  readonly kind: "begin" | "end" | "main";
  readonly pattern?: Expression | undefined;
  readonly until?: Expression | undefined;
  readonly action: Statement;
}

// ----- parser -----

const BUILTIN_NAMES = new Set([
  "length",
  "substr",
  "index",
  "split",
  "sub",
  "gsub",
  "match",
  "sprintf",
  "sin",
  "cos",
  "atan2",
  "exp",
  "log",
  "sqrt",
  "int",
  "rand",
  "srand",
  "tolower",
  "toupper",
  "system",
  "close",
  "fflush",
]);

class Parser {
  readonly tokens: Token[];

  position = 0;

  readonly rules: Rule[] = [];

  readonly functions = new Map<string, { params: string[]; body: Statement }>();

  constructor(source: string) {
    this.tokens = tokenize(source);
  }

  peek(offset = 0): Token {
    return this.tokens[this.position + offset] ?? { kind: "eof", text: "" };
  }

  next(): Token {
    const token = this.peek();
    this.position++;

    return token;
  }

  is(text: string): boolean {
    const token = this.peek();

    return (token.kind === "op" || token.kind === "name") && token.text === text;
  }

  accept(text: string): boolean {
    if (!this.is(text)) return false;
    this.position++;

    return true;
  }

  expect(text: string): void {
    if (!this.accept(text))
      throw new AwkError(`syntax error: expected '${text}' near '${this.peek().text}'`);
  }

  skipNewlines(): void {
    while (this.peek().kind === "nl" || this.is(";")) this.position++;
  }

  optionalNewlines(): void {
    while (this.peek().kind === "nl") this.position++;
  }

  program(): void {
    this.skipNewlines();
    while (this.peek().kind !== "eof") {
      this.item();
      this.skipNewlines();
    }
  }

  item(): void {
    if (this.accept("function") || this.accept("func")) {
      const name = this.next().text;
      this.expect("(");
      const params: string[] = [];
      while (!this.is(")")) {
        params.push(this.next().text);
        this.accept(",");
        this.optionalNewlines();
      }
      this.expect(")");
      this.optionalNewlines();
      this.functions.set(name, { params, body: this.block() });

      return;
    }
    if (this.accept("BEGIN")) {
      this.rules.push({ kind: "begin", action: this.block() });

      return;
    }
    if (this.accept("END")) {
      this.rules.push({ kind: "end", action: this.block() });

      return;
    }
    let pattern: Expression | undefined;
    let until: Expression | undefined;
    if (!this.is("{")) {
      pattern = this.expression();
      if (this.accept(",")) {
        this.optionalNewlines();
        until = this.expression();
      }
    }
    const action: Statement = this.is("{")
      ? this.block()
      : (runtime) => {
          runtime.write(`${runtime.record}${runtime.special("ORS")}`, undefined);
        };
    this.rules.push({ kind: "main", pattern, until, action });
  }

  block(): Statement {
    this.expect("{");
    const body: Statement[] = [];
    this.skipNewlines();
    while (!this.is("}")) {
      if (this.peek().kind === "eof") throw new AwkError("syntax error: missing }");
      body.push(this.statement());
      this.skipNewlines();
    }
    this.expect("}");

    return (runtime) => {
      for (const statement of body) statement(runtime);
    };
  }

  terminator(): void {
    if (this.is("}")) return;
    if (this.peek().kind === "nl" || this.is(";")) this.position++;
    else if (this.peek().kind !== "eof")
      throw new AwkError(`syntax error near '${this.peek().text}'`);
  }

  simpleOrBlock(): Statement {
    this.optionalNewlines();
    if (this.accept(";")) return () => undefined;

    return this.statement();
  }

  statement(): Statement {
    if (this.is("{")) return this.block();
    if (this.accept("if")) return this.ifStatement();
    if (this.accept("while")) return this.whileStatement();
    if (this.accept("do")) return this.doStatement();
    if (this.accept("for")) return this.forStatement();
    const simple = this.simpleStatement();
    this.terminator();

    return simple;
  }

  ifStatement(): Statement {
    this.expect("(");
    const condition = this.expression();
    this.expect(")");
    const then = this.simpleOrBlock();
    const save = this.position;
    this.skipNewlines();
    let otherwise: Statement | undefined;
    if (this.accept("else")) otherwise = this.simpleOrBlock();
    else this.position = save;

    return (runtime) => {
      if (truthy(condition(runtime))) then(runtime);
      else otherwise?.(runtime);
    };
  }

  loop(
    condition: Expression | undefined,
    body: Statement,
    step?: Statement,
    doFirst = false,
  ): Statement {
    return (runtime) => {
      let first = doFirst;
      while (first || condition === undefined || truthy(condition(runtime))) {
        first = false;
        try {
          body(runtime);
        } catch (error) {
          if (error instanceof BreakSignal) break;
          if (!(error instanceof ContinueSignal)) throw error;
        }
        step?.(runtime);
        if (doFirst && condition !== undefined && !truthy(condition(runtime))) break;
      }
    };
  }

  whileStatement(): Statement {
    this.expect("(");
    const condition = this.expression();
    this.expect(")");

    return this.loop(condition, this.simpleOrBlock());
  }

  doStatement(): Statement {
    const body = this.simpleOrBlock();
    this.skipNewlines();
    this.expect("while");
    this.expect("(");
    const condition = this.expression();
    this.expect(")");
    this.terminator();

    return this.loop(condition, body, undefined, true);
  }

  forStatement(): Statement {
    this.expect("(");
    if (this.peek().kind === "name" && this.peek(1).text === "in" && this.peek(3).text === ")") {
      const variable = this.next().text;
      this.next();
      const array = this.next().text;
      this.expect(")");
      const body = this.simpleOrBlock();

      return (runtime) => {
        for (const key of [...runtime.array(array).keys()]) {
          runtime.assign(variable, new Numeric(key));
          try {
            body(runtime);
          } catch (error) {
            if (error instanceof BreakSignal) break;
            if (!(error instanceof ContinueSignal)) throw error;
          }
        }
      };
    }
    const init = this.is(";") ? undefined : this.simpleStatement();
    this.expect(";");
    const condition = this.is(";") ? undefined : this.expression();
    this.expect(";");
    const step = this.is(")") ? undefined : this.simpleStatement();
    this.expect(")");
    const body = this.simpleOrBlock();
    const run = this.loop(condition, body, step);

    return (runtime) => {
      init?.(runtime);
      run(runtime);
    };
  }

  expressionList(): Expression[] {
    const list: Expression[] = [];
    if (this.is(";") || this.is("}") || this.peek().kind === "nl" || this.is(">") || this.is(">>"))
      return list;
    do {
      this.optionalNewlines();
      list.push(this.expression(true));
    } while (this.accept(","));

    return list;
  }

  redirect(): { mode: string; target: Expression } | undefined {
    if (!this.is(">") && !this.is(">>")) return undefined;
    const mode = this.next().text;

    return { mode, target: this.concatenation(true).evaluate };
  }

  simpleStatement(): Statement {
    if (this.accept("print")) {
      const parenthesised = this.is("(");
      const save = this.position;
      let list = this.expressionList();
      if (
        parenthesised &&
        list.length === 1 &&
        this.peek().kind !== "nl" &&
        !this.is(";") &&
        !this.is("}") &&
        !this.is(">") &&
        !this.is(">>")
      ) {
        this.position = save;
        list = this.expressionList();
      }
      const redirect = this.redirect();

      return (runtime) => {
        const values =
          list.length === 0 ? [runtime.record] : list.map((item) => toStr(item(runtime)));
        const target =
          redirect === undefined
            ? undefined
            : { mode: redirect.mode, path: toStr(redirect.target(runtime)) };
        runtime.write(`${values.join(runtime.special("OFS"))}${runtime.special("ORS")}`, target);
      };
    }
    if (this.accept("printf")) {
      const parenthesised = this.accept("(");
      const list = this.expressionList();
      if (parenthesised) this.expect(")");
      const redirect = this.redirect();

      return (runtime) => {
        const [format, ...rest] = list.map((item) => toStr(item(runtime)));
        const target =
          redirect === undefined
            ? undefined
            : { mode: redirect.mode, path: toStr(redirect.target(runtime)) };
        runtime.write(formatPrintf(format ?? "", rest), target);
      };
    }
    if (this.accept("next")) {
      return () => {
        throw new NextSignal();
      };
    }
    if (this.accept("break")) {
      return () => {
        throw new BreakSignal();
      };
    }
    if (this.accept("continue")) {
      return () => {
        throw new ContinueSignal();
      };
    }
    if (this.accept("exit")) {
      const code =
        this.is(";") || this.is("}") || this.peek().kind === "nl" ? undefined : this.expression();

      return (runtime) => {
        throw new ExitSignal(code === undefined ? undefined : toNum(code(runtime)));
      };
    }
    if (this.accept("return")) {
      const value =
        this.is(";") || this.is("}") || this.peek().kind === "nl" ? undefined : this.expression();

      return (runtime) => {
        throw new ReturnSignal(value === undefined ? UNINITIALISED : value(runtime));
      };
    }
    if (this.accept("delete")) {
      const name = this.next().text;
      if (this.accept("[")) {
        const key = this.subscript();

        return (runtime) => {
          runtime.array(name).delete(key(runtime));
        };
      }

      return (runtime) => {
        runtime.array(name).clear();
      };
    }
    const expression = this.expression();

    return (runtime) => {
      expression(runtime);
    };
  }

  subscript(): (runtime: Runtime) => string {
    const parts: Expression[] = [this.expression()];
    while (this.accept(",")) parts.push(this.expression());
    this.expect("]");

    return (runtime) => parts.map((part) => toStr(part(runtime))).join(runtime.special("SUBSEP"));
  }

  // ----- expressions -----

  expression(noGreater = false): Expression {
    return this.assignment(noGreater).evaluate;
  }

  assignment(noGreater: boolean): Node {
    const left = this.ternary(noGreater);
    const token = this.peek();
    if (
      token.kind === "op" &&
      ["=", "+=", "-=", "*=", "/=", "%=", "^="].includes(token.text) &&
      left.assign !== undefined
    ) {
      this.position++;
      this.optionalNewlines();
      const right = this.assignment(noGreater).evaluate;
      const operator = token.text.slice(0, -1);
      const assign = left.assign;
      const evaluate: Expression = (runtime) => {
        const value =
          operator === ""
            ? right(runtime)
            : arithmetic(operator, left.evaluate(runtime), right(runtime));
        assign(runtime, value);

        return value;
      };

      return { evaluate };
    }

    return left;
  }

  ternary(noGreater: boolean): Node {
    const condition = this.or(noGreater);
    if (!this.accept("?")) return condition;
    this.optionalNewlines();
    const yes = this.assignment(noGreater).evaluate;
    this.optionalNewlines();
    this.expect(":");
    this.optionalNewlines();
    const no = this.assignment(noGreater).evaluate;

    return {
      evaluate: (runtime) => (truthy(condition.evaluate(runtime)) ? yes(runtime) : no(runtime)),
    };
  }

  or(noGreater: boolean): Node {
    let left = this.and(noGreater);
    while (this.accept("||")) {
      this.optionalNewlines();
      const previous = left.evaluate;
      const right = this.and(noGreater).evaluate;
      left = {
        evaluate: (runtime) => (truthy(previous(runtime)) || truthy(right(runtime)) ? 1 : 0),
      };
    }

    return left;
  }

  and(noGreater: boolean): Node {
    let left = this.membership(noGreater);
    while (this.accept("&&")) {
      this.optionalNewlines();
      const previous = left.evaluate;
      const right = this.membership(noGreater).evaluate;
      left = {
        evaluate: (runtime) => (truthy(previous(runtime)) && truthy(right(runtime)) ? 1 : 0),
      };
    }

    return left;
  }

  membership(noGreater: boolean): Node {
    let left = this.matching(noGreater);
    while (this.is("in")) {
      this.position++;
      const array = this.next().text;
      const key = left.evaluate;
      left = { evaluate: (runtime) => (runtime.array(array).has(toStr(key(runtime))) ? 1 : 0) };
    }

    return left;
  }

  matching(noGreater: boolean): Node {
    let left = this.comparison(noGreater);
    while (this.is("~") || this.is("!~")) {
      const negate = this.next().text === "!~";
      const subject = left.evaluate;
      const patternNode = this.comparison(noGreater);
      left = {
        evaluate: (runtime) => {
          const found = toRegExp(patternSource(patternNode, runtime)).test(toStr(subject(runtime)));

          return found !== negate ? 1 : 0;
        },
      };
    }

    return left;
  }

  comparison(noGreater: boolean): Node {
    const left = this.concatenation(noGreater);
    const token = this.peek();
    const operators = ["<", "<=", "==", "!=", ">=", ...(noGreater ? [] : [">"])];
    if (token.kind !== "op" || !operators.includes(token.text)) return left;
    this.position++;
    const right = this.concatenation(noGreater).evaluate;
    const first = left.evaluate;

    return {
      evaluate: (runtime) => {
        const order = compare(first(runtime), right(runtime));
        const result =
          token.text === "<"
            ? order < 0
            : token.text === "<="
              ? order <= 0
              : token.text === "=="
                ? order === 0
                : token.text === "!="
                  ? order !== 0
                  : token.text === ">="
                    ? order >= 0
                    : order > 0;

        return result ? 1 : 0;
      },
    };
  }

  startsOperand(): boolean {
    const token = this.peek();
    if (token.kind === "call") return true;
    if (token.kind === "num" || token.kind === "str") return true;
    if (token.kind === "name") return !STATEMENT_WORDS.has(token.text);

    return token.kind === "op" && ["$", "(", "++", "--"].includes(token.text);
  }

  concatenation(noGreater: boolean): Node {
    let left = this.additive(noGreater);
    while (this.startsOperand()) {
      const previous = left.evaluate;
      const right = this.additive(noGreater).evaluate;
      left = { evaluate: (runtime) => toStr(previous(runtime)) + toStr(right(runtime)) };
    }

    return left;
  }

  additive(noGreater: boolean): Node {
    let left = this.multiplicative(noGreater);
    while (this.is("+") || this.is("-")) {
      const operator = this.next().text;
      const previous = left.evaluate;
      const right = this.multiplicative(noGreater).evaluate;
      left = { evaluate: (runtime) => arithmetic(operator, previous(runtime), right(runtime)) };
    }

    return left;
  }

  multiplicative(noGreater: boolean): Node {
    let left = this.unary(noGreater);
    while (this.is("*") || this.is("/") || this.is("%")) {
      const operator = this.next().text;
      const previous = left.evaluate;
      const right = this.unary(noGreater).evaluate;
      left = { evaluate: (runtime) => arithmetic(operator, previous(runtime), right(runtime)) };
    }

    return left;
  }

  unary(noGreater: boolean): Node {
    if (this.accept("!")) {
      const operand = this.unary(noGreater).evaluate;

      return { evaluate: (runtime) => (truthy(operand(runtime)) ? 0 : 1) };
    }
    if (this.is("-") || this.is("+")) {
      const negate = this.next().text === "-";
      const operand = this.unary(noGreater).evaluate;

      return {
        evaluate: (runtime) => (negate ? -toNum(operand(runtime)) : toNum(operand(runtime))),
      };
    }

    return this.power(noGreater);
  }

  power(noGreater: boolean): Node {
    const base = this.postfix(noGreater);
    if (!this.accept("^")) return base;
    const exponent = this.unary(noGreater).evaluate;

    return { evaluate: (runtime) => toNum(base.evaluate(runtime)) ** toNum(exponent(runtime)) };
  }

  postfix(noGreater: boolean): Node {
    if (this.is("++") || this.is("--")) {
      const delta = this.next().text === "++" ? 1 : -1;
      const target = this.primary(noGreater);

      return {
        evaluate: (runtime) => {
          const value = toNum(target.evaluate(runtime)) + delta;
          target.assign?.(runtime, value);

          return value;
        },
      };
    }
    const target = this.primary(noGreater);
    if ((this.is("++") || this.is("--")) && target.assign !== undefined) {
      const delta = this.next().text === "++" ? 1 : -1;

      return {
        evaluate: (runtime) => {
          const before = toNum(target.evaluate(runtime));
          target.assign?.(runtime, before + delta);

          return before;
        },
      };
    }

    return target;
  }

  arguments(): Node[] {
    const args: Node[] = [];
    this.expect("(");
    this.optionalNewlines();
    while (!this.is(")")) {
      args.push(this.assignment(false));
      this.optionalNewlines();
      if (!this.accept(",")) break;
      this.optionalNewlines();
    }
    this.expect(")");

    return args;
  }

  primary(noGreater: boolean): Node {
    const token = this.next();
    if (token.kind === "num") return { evaluate: () => Number(token.text) };
    if (token.kind === "str") return { evaluate: () => token.text };
    if (token.kind === "re") {
      const pattern = toRegExp(token.text);

      return { regex: token.text, evaluate: (runtime) => (pattern.test(runtime.record) ? 1 : 0) };
    }
    if (token.kind === "op" && token.text === "(") {
      this.optionalNewlines();
      const inner = this.assignment(false);
      this.optionalNewlines();
      this.expect(")");

      return { evaluate: inner.evaluate };
    }
    if (token.kind === "op" && token.text === "$") {
      const index = this.unaryForField(noGreater);

      return {
        evaluate: (runtime) => runtime.getField(Math.trunc(toNum(index(runtime)))),
        assign: (runtime, value) => {
          runtime.setField(Math.trunc(toNum(index(runtime))), toStr(value));
        },
      };
    }
    if (token.kind === "call") return this.call(token.text);
    if (token.kind === "name") {
      const name = token.text;
      if (this.accept("[")) {
        const key = this.subscript();

        return {
          evaluate: (runtime) => runtime.array(name).get(key(runtime)) ?? UNINITIALISED,
          assign: (runtime, value) => {
            runtime.array(name).set(key(runtime), value);
          },
        };
      }

      return {
        arrayName: name,
        evaluate: (runtime) => runtime.variable(name),
        assign: (runtime, value) => {
          runtime.assign(name, value);
        },
      };
    }

    throw new AwkError(`syntax error near '${token.text}'`);
  }

  unaryForField(noGreater: boolean): Expression {
    if (this.is("++") || this.is("--")) return this.postfix(noGreater).evaluate;

    return this.primary(noGreater).evaluate;
  }

  call(name: string): Node {
    if (name === "getline" || name === "system" || name === "close" || name === "fflush") {
      this.arguments();

      return { evaluate: () => 0 };
    }
    const args = this.arguments();
    if (BUILTIN_NAMES.has(name)) return { evaluate: (runtime) => builtin(name, args, runtime) };

    return {
      evaluate: (runtime) => {
        const definition = this.functions.get(name) ?? runtime.functions.get(name);
        if (definition === undefined) throw new AwkError(`calling undefined function ${name}`);
        const cells = new Map<string, Cell>();
        for (const [index, parameter] of definition.params.entries()) {
          const argument = args[index];
          if (argument === undefined) continue;
          const reference = argumentArray(argument, runtime);
          cells.set(parameter, reference ?? argument.evaluate(runtime));
        }
        runtime.frames.push({ cells });
        try {
          definition.body(runtime);

          return UNINITIALISED;
        } catch (error) {
          if (error instanceof ReturnSignal) return error.value;
          throw error;
        } finally {
          runtime.frames.pop();
        }
      },
    };
  }
}

/** The array an argument names when it is a bare variable already holding one, so a function can fill it. */
function argumentArray(argument: Node, runtime: Runtime): Map<string, Value> | undefined {
  if (argument.arrayName === undefined) return undefined;
  const cell = runtime.lookup(argument.arrayName);

  return cell instanceof Map ? cell : undefined;
}

function arithmetic(operator: string, left: Value, right: Value): number {
  const a = toNum(left);
  const b = toNum(right);
  switch (operator) {
    case "+":
      return a + b;
    case "-":
      return a - b;
    case "*":
      return a * b;
    case "/":
      if (b === 0) throw new AwkError("division by zero");

      return a / b;
    case "%":
      if (b === 0) throw new AwkError("division by zero in %");

      return a % b;
    default:
      return a ** b;
  }
}

function patternSource(node: Node | undefined, runtime: Runtime): string {
  return node?.regex ?? toStr(node?.evaluate(runtime) ?? "");
}

function substitution(args: readonly Node[], runtime: Runtime, all: boolean): number {
  const [patternNode, replacementNode, targetNode] = args;
  if (patternNode === undefined || replacementNode === undefined)
    throw new AwkError("sub: too few arguments");
  const pattern = toRegExp(patternSource(patternNode, runtime), all ? "g" : "");
  const replacement = toStr(replacementNode.evaluate(runtime));
  const current =
    targetNode === undefined ? toStr(runtime.getField(0)) : toStr(targetNode.evaluate(runtime));
  let count = 0;
  const replaced = current.replace(pattern, (matched: string) => {
    count++;

    return replacement.replace(/\\&|&|\\\\/g, (token) =>
      token === "&" ? matched : token === "\\&" ? "&" : "\\",
    );
  });
  if (count > 0) {
    if (targetNode === undefined) runtime.setField(0, replaced);
    else targetNode.assign?.(runtime, replaced);
  }

  return count;
}

function builtin(name: string, args: readonly Node[], runtime: Runtime): Value {
  const value = (index: number): Value => args[index]?.evaluate(runtime) ?? UNINITIALISED;
  const text = (index: number): string => toStr(value(index));
  const number = (index: number): number => toNum(value(index));
  switch (name) {
    case "length": {
      if (args.length === 0) return runtime.record.length;
      const probe = args[0]?.evaluate(runtime);

      return toStr(probe ?? "").length;
    }
    case "substr": {
      const source = text(0);
      const start = Math.round(number(1));
      const length = args.length > 2 ? Math.round(number(2)) : Number.POSITIVE_INFINITY;
      const from = Math.max(start, 1);
      const to = start + length;

      return to <= from ? "" : source.slice(from - 1, Number.isFinite(to) ? to - 1 : undefined);
    }
    case "index":
      return text(0).indexOf(text(1)) + 1;
    case "split": {
      const separator = args.length > 2 ? patternSource(args[2], runtime) : runtime.special("FS");
      const source = text(0);
      const parts =
        source === ""
          ? []
          : separator === " "
            ? source.split(/[ \t\n]+/).filter((part) => part !== "")
            : separator.length === 1
              ? source.split(separator)
              : source.split(toRegExp(separator));
      splitInto(runtime, args, parts);

      return parts.length;
    }
    case "sub":
      return substitution(args, runtime, false);
    case "gsub":
      return substitution(args, runtime, true);
    case "match": {
      const found = toRegExp(patternSource(args[1], runtime)).exec(text(0));
      runtime.recordMatch(found);

      return runtime.rstart;
    }
    case "sprintf":
      return formatPrintf(
        text(0),
        args.slice(1).map((_node, index) => text(index + 1)),
      );
    case "sin":
      return Math.sin(number(0));
    case "cos":
      return Math.cos(number(0));
    case "atan2":
      return Math.atan2(number(0), number(1));
    case "exp":
      return Math.exp(number(0));
    case "log":
      return Math.log(number(0));
    case "sqrt":
      return Math.sqrt(number(0));
    case "int":
      return Math.trunc(number(0));
    case "rand":
      return Math.random();
    case "srand":
      return 0;
    case "tolower":
      return text(0).toLowerCase();
    case "toupper":
      return text(0).toUpperCase();
    default:
      return 0;
  }
}

/** Fills the array named by split's second argument. */
function splitInto(runtime: Runtime, args: readonly Node[], parts: readonly string[]): void {
  const name = args[1]?.arrayName;
  if (name === undefined) return;
  const array = runtime.array(name);
  array.clear();
  for (const [index, part] of parts.entries()) array.set(String(index + 1), new Numeric(part));
}

// ----- driver -----

function assignmentOperand(runtime: Runtime, text: string): boolean {
  const match = /^([A-Za-z_]\w*)=(.*)$/s.exec(text);
  if (match === null) return false;
  runtime.assign(
    match[1] ?? "",
    new Numeric((match[2] ?? "").replace(/\\(.)/g, (_all, c: string) => STRING_ESCAPES[c] ?? c)),
  );

  return true;
}

/** The text of an input operand, or undefined (after a message) when it cannot be read. */
function inputText(context: ProgramContext, file: string | undefined): string | undefined {
  if (file === undefined || file === "-") return context.stdinText();
  try {
    return fs.readFileSync(context.abs(file), "utf8");
  } catch {
    context.err(`awk: cannot open ${file} (No such file or directory)\n`);

    return undefined;
  }
}

/** Feeds each record of `text` to the main rules. */
function processRecords(text: string, main: readonly Rule[], runtime: Runtime): void {
  const lines = text.split("\n");
  if (text.endsWith("\n") || text === "") lines.pop();
  for (const line of lines) {
    runtime.advance(line);
    try {
      for (const rule of main) if (ruleSelects(rule, runtime)) rule.action(runtime);
    } catch (error) {
      if (!(error instanceof NextSignal)) throw error;
    }
  }
}

/** Reads every input operand through the main rules, returning 2 when one could not be opened. */
function processInput(
  context: ProgramContext,
  operands: readonly string[],
  main: readonly Rule[],
  runtime: Runtime,
): number {
  const files = operands.filter((operand) => !assignmentOperand(runtime, operand));
  let status = 0;
  for (const file of files.length === 0 ? [undefined] : files) {
    const text = inputText(context, file);
    if (text === undefined) {
      status = 2;
      continue;
    }
    runtime.startFile(file ?? "");
    processRecords(text, main, runtime);
  }

  return status;
}

function runRules(parser: Parser, kind: Rule["kind"], runtime: Runtime): void {
  for (const rule of parser.rules) if (rule.kind === kind) rule.action(runtime);
}

function execute(
  context: ProgramContext,
  source: string,
  operands: readonly string[],
  runtime: Runtime,
): number {
  const parser = new Parser(source);
  parser.program();
  for (const [name, definition] of parser.functions) runtime.functions.set(name, definition);
  let status = 0;
  const runEnd = (): void => {
    try {
      runRules(parser, "end", runtime);
    } catch (error) {
      if (!(error instanceof ExitSignal)) throw error;
      status = error.status ?? status;
    }
  };
  try {
    runRules(parser, "begin", runtime);
    const main = parser.rules.filter((rule) => rule.kind === "main");
    if (main.length > 0 || parser.rules.some((rule) => rule.kind === "end")) {
      status = processInput(context, operands, main, runtime);
    }
  } catch (error) {
    if (!(error instanceof ExitSignal)) throw error;
    status = error.status ?? status;
  }
  runEnd();

  return status;
}

function ruleSelects(rule: Readonly<Rule>, runtime: Runtime): boolean {
  if (rule.pattern === undefined) return true;
  if (rule.until === undefined) return truthy(rule.pattern(runtime));
  if (runtime.openRanges.has(rule)) {
    if (truthy(rule.until(runtime))) runtime.openRanges.delete(rule);

    return true;
  }
  if (!truthy(rule.pattern(runtime))) return false;
  if (!truthy(rule.until(runtime))) runtime.openRanges.add(rule);

  return true;
}

export const awk: Program = (context) => {
  const runtime = new Runtime(context);
  let program: string | undefined;
  const operands: string[] = [];
  const args = context.args;
  for (let index = 0; index < args.length; index++) {
    const argument = args[index] ?? "";
    if (program === undefined && argument === "-F") runtime.globals.set("FS", args[++index] ?? " ");
    else if (program === undefined && argument.startsWith("-F"))
      runtime.globals.set("FS", argument.slice(2) === "t" ? "\t" : argument.slice(2));
    else if (program === undefined && argument === "-v")
      assignmentOperand(runtime, args[++index] ?? "");
    else if (program === undefined && argument === "-f")
      program = fs.readFileSync(context.abs(args[++index] ?? ""), "utf8");
    else if (program === undefined && argument === "--") continue;
    else if (program === undefined && argument.startsWith("-") && argument !== "-") continue;
    else if (program === undefined) program = argument;
    else operands.push(argument);
  }
  if (program === undefined) {
    context.err("usage: awk [-F fs][-v var=value][prog | -f progfile][file ...]\n");

    return SYNTAX_STATUS;
  }
  try {
    return execute(context, program, operands, runtime);
  } catch (error) {
    if (!(error instanceof AwkError)) throw error;
    context.err(`awk: ${error.message}\n`);

    return SYNTAX_STATUS;
  }
};
