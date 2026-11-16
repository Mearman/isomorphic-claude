/**
 * The grammar of the shim's shell: a lexer and a recursive-descent parser for the POSIX shell language with the bash additions scripts rely on (`[[ ]]`, `(( ))`, arrays, `function`, here-strings). Words stay as their source text: the interpreter expands them, so the parser only finds where each word ends.
 */

/** A redirection: the descriptor it applies to, the operator and its target word or here-document. */
export interface Redirection {
  fd: number | undefined;
  op: string;
  target: string;
  heredoc?: Heredoc;
}

/** The body of a here-document: whether the delimiter was quoted (no expansion) and the text. */
export interface Heredoc {
  quoted: boolean;
  body: string;
}

/** A variable assignment: `name=value`, `name[index]=value`, `name+=value` or `name=(a b c)`. */
export interface Assignment {
  name: string;
  index: string | undefined;
  append: boolean;
  value: string;
  array: string[] | undefined;
}

interface Redirected {
  redirs: Redirection[];
}

export interface Simple extends Redirected {
  t: "simple";
  assigns: Assignment[];
  words: string[];
}

export interface If extends Redirected {
  t: "if";
  branches: { cond: List; body: List }[];
  otherwise: List | undefined;
}

export interface While extends Redirected {
  t: "while";
  until: boolean;
  cond: List;
  body: List;
}

export interface For extends Redirected {
  t: "for";
  name: string;
  items: string[] | undefined;
  body: List;
}

export interface ArithFor extends Redirected {
  t: "arithfor";
  init: string;
  cond: string;
  step: string;
  body: List;
}

export interface Case extends Redirected {
  t: "case";
  subject: string;
  clauses: { patterns: string[]; body: List }[];
}

export interface Group extends Redirected {
  t: "group";
  body: List;
}

export interface Subshell extends Redirected {
  t: "subshell";
  body: List;
}

export interface ArithCommand extends Redirected {
  t: "arith";
  expression: string;
}

export interface DoubleBracket extends Redirected {
  t: "dbracket";
  expression: string;
}

export interface FunctionDefinition extends Redirected {
  t: "function";
  name: string;
  body: Command;
}

export type Command =
  | Simple
  | If
  | While
  | For
  | ArithFor
  | Case
  | Group
  | Subshell
  | ArithCommand
  | DoubleBracket
  | FunctionDefinition;

/** Commands joined by `|`, optionally negated with `!`. */
export interface Pipeline {
  negate: boolean;
  commands: Command[];
}

/** Pipelines joined by `&&` and `||`; `background` is set for a trailing `&`. */
export interface AndOr {
  first: Pipeline;
  rest: { op: "&&" | "||"; pipeline: Pipeline }[];
  background: boolean;
}

export type List = AndOr[];

type Token =
  | { k: "word"; raw: string }
  | { k: "op"; v: string }
  | { k: "nl" }
  | { k: "io"; n: number }
  | {
      k: "heredoc";
      strip: boolean;
      quoted: boolean;
      delim: string;
      body: string;
      fd: number | undefined;
    }
  | { k: "arith"; raw: string }
  | { k: "arithfor"; raw: string }
  | { k: "dbracket"; raw: string };

const OPERATORS = [
  "<<<",
  "&>>",
  "<<-",
  ";;&",
  "&&",
  "||",
  ";;",
  ";&",
  "|&",
  ">>",
  "<<",
  ">&",
  "<&",
  "&>",
  ">|",
  "<>",
  ";",
  "&",
  "|",
  "(",
  ")",
  "<",
  ">",
];
const REDIRECTION_OPERATORS = [">", ">>", "<", ">&", "<&", "&>", "&>>", ">|", "<>", "<<<"];
const BLANKS = new Set([" ", "\t"]);
const WORD_ENDERS = new Set([" ", "\t", "\n", ";", "&", "|", "(", ")", "<", ">"]);
const RESERVED_AFTER = new Set([
  "if",
  "then",
  "else",
  "elif",
  "do",
  "while",
  "until",
  "!",
  "{",
  "case",
]);
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)(?:\[([^\]]*)\])?(\+?)=/;

/** The index just past the `)` that closes a `$(` whose body starts at `start`, honouring quotes and nested parentheses. */
export function skipParenthesised(source: string, start: number): number {
  let depth = 1;
  let index = start;
  while (index < source.length && depth > 0) {
    const char = source.charAt(index);
    if (char === "\\") index += 2;
    else if (char === "'") {
      const end = source.indexOf("'", index + 1);
      index = end < 0 ? source.length : end + 1;
    } else if (char === '"') index = skipDoubleQuoted(source, index + 1);
    else {
      if (char === "(") depth++;
      else if (char === ")") depth--;
      index++;
    }
  }

  return index;
}

/** The index just past the `}` that closes a `${` whose body starts at `start`. */
export function skipBraced(source: string, start: number): number {
  let depth = 1;
  let index = start;
  while (index < source.length && depth > 0) {
    const char = source.charAt(index);
    if (char === "\\") index += 2;
    else if (char === "'") {
      const end = source.indexOf("'", index + 1);
      index = end < 0 ? source.length : end + 1;
    } else if (char === '"') index = skipDoubleQuoted(source, index + 1);
    else if (char === "$" && source.charAt(index + 1) === "{") {
      depth++;
      index += 2;
    } else {
      if (char === "}") depth--;
      index++;
    }
  }

  return index;
}

/** The index just past the closing backtick of a command substitution whose body starts at `start`. */
export function skipBackticked(source: string, start: number): number {
  let index = start;
  while (index < source.length && source.charAt(index) !== "`") {
    index += source.charAt(index) === "\\" ? 2 : 1;
  }

  return index + 1;
}

/** The index just past the closing quote of a double-quoted string whose body starts at `start`. */
export function skipDoubleQuoted(source: string, start: number): number {
  let index = start;
  while (index < source.length && source.charAt(index) !== '"') {
    const char = source.charAt(index);
    if (char === "\\") index += 2;
    else if (char === "$" && source.charAt(index + 1) === "(") {
      index = skipParenthesised(source, index + 2);
    } else if (char === "$" && source.charAt(index + 1) === "{") {
      index = skipBraced(source, index + 2);
    } else if (char === "`") index = skipBackticked(source, index + 1);
    else index++;
  }

  return index + 1;
}

/** The index just past the word that starts at `start`: quotes, substitutions and escapes are kept inside it. */
function wordEnd(source: string, start: number): number {
  let index = start;
  while (index < source.length) {
    const char = source.charAt(index);
    if (WORD_ENDERS.has(char)) {
      // `name=(` begins an array literal, which belongs to the word.
      if (
        char === "(" &&
        /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=$/.test(source.slice(start, index))
      ) {
        index = skipParenthesised(source, index + 1);
        continue;
      }
      break;
    }
    if (char === "\\") index += 2;
    else if (char === "'") {
      const end = source.indexOf("'", index + 1);
      index = end < 0 ? source.length : end + 1;
    } else if (char === '"') index = skipDoubleQuoted(source, index + 1);
    else if (char === "$" && source.charAt(index + 1) === "'") {
      let end = index + 2;
      while (end < source.length && source.charAt(end) !== "'")
        end += source.charAt(end) === "\\" ? 2 : 1;
      index = end + 1;
    } else if (char === "$" && source.charAt(index + 1) === "(") {
      index = skipParenthesised(source, index + 2);
    } else if (char === "$" && source.charAt(index + 1) === "{") {
      index = skipBraced(source, index + 2);
    } else if (char === "`") index = skipBackticked(source, index + 1);
    else index++;
  }

  return Math.min(index, source.length);
}

/** Removes the quoting from a here-document delimiter and says whether any was present. */
function unquoteDelimiter(raw: string): { text: string; quoted: boolean } {
  const quoted = /['"\\]/.test(raw);

  return { text: raw.replace(/\\(.)/g, "$1").replace(/['"]/g, ""), quoted };
}

/** Whether the previous token leaves the lexer where a command may start. */
function atCommandStart(previous: Token | undefined): boolean {
  if (previous === undefined || previous.k === "nl") return true;
  if (previous.k === "op") return previous.v !== ")" && previous.v !== "<" && previous.v !== ">";
  if (previous.k === "word") return RESERVED_AFTER.has(previous.raw);

  return false;
}

/** The raw text between `((` at `start` and its matching `))`, and the index after them. */
function arithmeticBody(source: string, start: number): { raw: string; end: number } {
  let depth = 0;
  let index = start;
  while (index < source.length) {
    const char = source.charAt(index);
    if (char === "(") depth++;
    else if (char === ")") {
      if (depth === 0 && source.charAt(index + 1) === ")") {
        return { raw: source.slice(start, index), end: index + 2 };
      }
      depth--;
    }
    index++;
  }
  throw new SyntaxError("unexpected EOF while looking for matching `))'");
}

/** The index of the `]]` that closes a `[[` whose body starts at `start`, or -1. */
function findDoubleBracketClose(source: string, start: number): number {
  let close = start;
  while (close < source.length) {
    const candidate = wordEnd(source, close);
    if (candidate === close) close++;
    else {
      if (source.slice(close, candidate) === "]]") return close;
      close = candidate;
    }
  }

  return -1;
}

/** Splits source text into tokens, reading here-document bodies where the grammar puts them. */
export function lex(source: string): Token[] {
  const tokens: Token[] = [];
  const pending: Extract<Token, { k: "heredoc" }>[] = [];
  let index = 0;
  const readBodies = (): void => {
    for (const heredoc of pending) {
      const lines: string[] = [];
      while (index < source.length) {
        let end = source.indexOf("\n", index);
        if (end < 0) end = source.length;
        const line = source.slice(index, end);
        index = Math.min(end + 1, source.length);
        const compared = heredoc.strip ? line.replace(/^\t+/, "") : line;
        if (compared === heredoc.delim) break;
        lines.push(heredoc.strip ? compared : line);
      }
      heredoc.body = lines.length > 0 ? `${lines.join("\n")}\n` : "";
    }
    pending.length = 0;
  };
  while (index < source.length) {
    const char = source.charAt(index);
    const previous = tokens[tokens.length - 1];
    if (BLANKS.has(char)) index++;
    else if (char === "\\" && source.charAt(index + 1) === "\n") index += 2;
    else if (char === "\n") {
      tokens.push({ k: "nl" });
      index++;
      readBodies();
    } else if (char === "#") {
      while (index < source.length && source.charAt(index) !== "\n") index++;
    } else if (char === "(" && source.charAt(index + 1) === "(" && atCommandStart(previous)) {
      const body = arithmeticBody(source, index + 2);
      tokens.push({ k: "arith", raw: body.raw });
      index = body.end;
    } else if (
      char === "(" &&
      source.charAt(index + 1) === "(" &&
      previous?.k === "word" &&
      previous.raw === "for"
    ) {
      const body = arithmeticBody(source, index + 2);
      tokens.push({ k: "arithfor", raw: body.raw });
      index = body.end;
    } else if ("&|;<>()".includes(char)) {
      const operator = OPERATORS.find((candidate) => source.startsWith(candidate, index)) ?? char;
      index += operator.length;
      let fd: number | undefined;
      if (previous?.k === "io") {
        fd = previous.n;
        tokens.pop();
      }
      if (operator === "<<" || operator === "<<-") {
        while (BLANKS.has(source.charAt(index))) index++;
        const end = wordEnd(source, index);
        const delimiter = unquoteDelimiter(source.slice(index, end));
        index = end;
        const heredoc: Extract<Token, { k: "heredoc" }> = {
          k: "heredoc",
          strip: operator === "<<-",
          quoted: delimiter.quoted,
          delim: delimiter.text,
          body: "",
          fd,
        };
        tokens.push(heredoc);
        pending.push(heredoc);
      } else if (fd === undefined) tokens.push({ k: "op", v: operator });
      else tokens.push({ k: "io", n: fd }, { k: "op", v: operator });
    } else {
      const end = wordEnd(source, index);
      const raw = source.slice(index, end);
      index = end;
      const next = source.charAt(index);
      if (/^[0-9]+$/.test(raw) && (next === "<" || next === ">"))
        tokens.push({ k: "io", n: Number(raw) });
      else if (raw === "[[" && atCommandStart(previous)) {
        const found = findDoubleBracketClose(source, index);
        if (found < 0) throw new SyntaxError("unexpected EOF while looking for `]]'");
        tokens.push({ k: "dbracket", raw: source.slice(index, found) });
        index = found + 2;
      } else tokens.push({ k: "word", raw });
    }
  }
  readBodies();

  return tokens;
}

/** Fixes the `io` tokens that were not followed by an operator (a number is a word then). */
function normalise(tokens: readonly Token[]): Token[] {
  return tokens.map((token, position) => {
    if (token.k !== "io") return token;
    const next = tokens[position + 1];

    return next?.k === "op" ? token : { k: "word", raw: String(token.n) };
  });
}

class Parser {
  private position = 0;

  private readonly tokens: Token[];

  constructor(tokens: readonly Token[]) {
    this.tokens = [...tokens];
  }

  private peek(offset = 0): Token | undefined {
    return this.tokens[this.position + offset];
  }

  private fail(): never {
    const token = this.peek();
    const shown =
      token === undefined
        ? "end of file"
        : token.k === "word"
          ? token.raw
          : token.k === "op"
            ? token.v
            : "newline";
    throw new SyntaxError(`syntax error near unexpected token \`${shown}'`);
  }

  private isWord(raw: string, offset = 0): boolean {
    const token = this.peek(offset);

    return token?.k === "word" && token.raw === raw;
  }

  private isOp(value: string): boolean {
    const token = this.peek();

    return token?.k === "op" && token.v === value;
  }

  private expectWord(raw: string): void {
    if (!this.isWord(raw)) this.fail();
    this.position++;
  }

  private skipNewlines(): void {
    while (this.peek()?.k === "nl") this.position++;
  }

  private skipSeparators(): void {
    while (this.peek()?.k === "nl" || this.isOp(";")) this.position++;
  }

  /** Parses a list up to (not including) one of the reserved words or operators in `stops`. */
  list(stops: ReadonlySet<string>): List {
    const items: List = [];
    this.skipSeparators();
    while (this.peek() !== undefined) {
      const token = this.peek();
      if (token?.k === "word" && stops.has(token.raw)) break;
      if (token?.k === "op" && stops.has(token.v)) break;
      const item = this.andOr();
      items.push(item);
      if (this.isOp("&")) {
        item.background = true;
        this.position++;
      } else if (this.isOp(";") || this.peek()?.k === "nl") this.position++;
      else break;
      this.skipSeparators();
    }

    return items;
  }

  private andOr(): AndOr {
    const first = this.pipeline();
    const rest: AndOr["rest"] = [];
    for (;;) {
      const token = this.peek();
      if (token?.k !== "op" || (token.v !== "&&" && token.v !== "||")) break;
      this.position++;
      this.skipNewlines();
      rest.push({ op: token.v, pipeline: this.pipeline() });
    }

    return { first, rest, background: false };
  }

  private pipeline(): Pipeline {
    let negate = false;
    while (this.isWord("!")) {
      negate = !negate;
      this.position++;
    }
    const commands = [this.command()];
    while (this.isOp("|") || this.isOp("|&")) {
      this.position++;
      this.skipNewlines();
      commands.push(this.command());
    }

    return { negate, commands };
  }

  private redirections(): Redirection[] {
    const redirs: Redirection[] = [];
    for (;;) {
      const token = this.peek();
      if (token?.k === "heredoc") {
        redirs.push({
          fd: token.fd,
          op: "<<",
          target: token.delim,
          heredoc: { quoted: token.quoted, body: token.body },
        });
        this.position++;
      } else if (token?.k === "io" && this.peek(1)?.k === "op") {
        const operator = this.peek(1);
        const target = this.peek(2);
        if (operator?.k !== "op" || target?.k !== "word") this.fail();
        redirs.push({ fd: token.n, op: operator.v, target: target.raw });
        this.position += 3;
      } else if (token?.k === "op" && REDIRECTION_OPERATORS.includes(token.v)) {
        const target = this.peek(1);
        if (target?.k !== "word") this.fail();
        redirs.push({ fd: undefined, op: token.v, target: target.raw });
        this.position += 2;
      } else break;
    }

    return redirs;
  }

  private command(): Command {
    const token = this.peek();
    if (token === undefined) this.fail();
    let command: Command;
    if (token.k === "arith") {
      this.position++;
      command = { t: "arith", expression: token.raw, redirs: [] };
    } else if (token.k === "dbracket") {
      this.position++;
      command = { t: "dbracket", expression: token.raw, redirs: [] };
    } else if (token.k === "op" && token.v === "(") command = this.subshell();
    else if (token.k === "word") command = this.wordCommand(token.raw);
    else if (token.k === "nl" || (token.k === "op" && !REDIRECTION_OPERATORS.includes(token.v))) {
      this.fail();
    } else command = this.simple();
    if (command.t !== "simple" && command.t !== "function")
      command.redirs.push(...this.redirections());

    return command;
  }

  private wordCommand(raw: string): Command {
    switch (raw) {
      case "if":
        return this.ifCommand();
      case "while":
      case "until":
        return this.whileCommand(raw === "until");
      case "for":
        return this.forCommand();
      case "case":
        return this.caseCommand();
      case "{": {
        this.position++;
        const body = this.list(new Set(["}"]));
        this.expectWord("}");

        return { t: "group", body, redirs: [] };
      }
      case "function":
        return this.functionKeyword();
      default: {
        const next = this.peek(1);
        const after = this.peek(2);
        if (
          NAME.test(raw) &&
          next?.k === "op" &&
          next.v === "(" &&
          after?.k === "op" &&
          after.v === ")"
        ) {
          this.position += 3;
          this.skipNewlines();

          return { t: "function", name: raw, body: this.command(), redirs: [] };
        }

        return this.simple();
      }
    }
  }

  private subshell(): Subshell {
    this.position++;
    const body = this.list(new Set([")"]));
    if (!this.isOp(")")) this.fail();
    this.position++;

    return { t: "subshell", body, redirs: [] };
  }

  private ifCommand(): If {
    this.position++;
    const branches: If["branches"] = [];
    let otherwise: List | undefined;
    const stops = new Set(["then"]);
    const cond = this.list(stops);
    this.expectWord("then");
    branches.push({ cond, body: this.list(new Set(["elif", "else", "fi"])) });
    for (;;) {
      if (this.isWord("elif")) {
        this.position++;
        const elifCond = this.list(stops);
        this.expectWord("then");
        branches.push({ cond: elifCond, body: this.list(new Set(["elif", "else", "fi"])) });
      } else if (this.isWord("else")) {
        this.position++;
        otherwise = this.list(new Set(["fi"]));
      } else break;
    }
    this.expectWord("fi");

    return { t: "if", branches, otherwise, redirs: [] };
  }

  private whileCommand(until: boolean): While {
    this.position++;
    const cond = this.list(new Set(["do"]));
    this.expectWord("do");
    const body = this.list(new Set(["done"]));
    this.expectWord("done");

    return { t: "while", until, cond, body, redirs: [] };
  }

  private forCommand(): For | ArithFor {
    this.position++;
    const token = this.peek();
    if (token?.k === "arithfor") {
      this.position++;
      this.skipSeparators();
      this.expectWord("do");
      const body = this.list(new Set(["done"]));
      this.expectWord("done");
      const [init = "", cond = "", step = ""] = token.raw.split(";");

      return { t: "arithfor", init, cond, step, body, redirs: [] };
    }
    if (token?.k !== "word" || !NAME.test(token.raw)) this.fail();
    this.position++;
    this.skipNewlines();
    let items: string[] | undefined;
    if (this.isWord("in")) {
      this.position++;
      items = [];
      for (let next = this.peek(); next?.k === "word"; next = this.peek()) {
        items.push(next.raw);
        this.position++;
      }
    }
    this.skipSeparators();
    this.expectWord("do");
    const body = this.list(new Set(["done"]));
    this.expectWord("done");

    return { t: "for", name: token.raw, items, body, redirs: [] };
  }

  private caseCommand(): Case {
    this.position++;
    const subject = this.peek();
    if (subject?.k !== "word") this.fail();
    this.position++;
    this.skipNewlines();
    this.expectWord("in");
    this.skipSeparators();
    const clauses: Case["clauses"] = [];
    while (!this.isWord("esac")) {
      if (this.isOp("(")) this.position++;
      const patterns: string[] = [];
      for (;;) {
        const pattern = this.peek();
        if (pattern?.k !== "word") this.fail();
        patterns.push(pattern.raw);
        this.position++;
        if (this.isOp("|")) this.position++;
        else break;
      }
      if (!this.isOp(")")) this.fail();
      this.position++;
      const body = this.list(new Set([";;", ";&", ";;&", "esac"]));
      clauses.push({ patterns, body });
      if (this.isOp(";;") || this.isOp(";&") || this.isOp(";;&")) this.position++;
      this.skipSeparators();
    }
    this.expectWord("esac");

    return { t: "case", subject: subject.raw, clauses, redirs: [] };
  }

  private functionKeyword(): FunctionDefinition {
    this.position++;
    const name = this.peek();
    if (name?.k !== "word") this.fail();
    this.position++;
    if (this.isOp("(")) {
      this.position++;
      if (!this.isOp(")")) this.fail();
      this.position++;
    }
    this.skipNewlines();

    return { t: "function", name: name.raw, body: this.command(), redirs: [] };
  }

  private simple(): Simple {
    const assigns: Assignment[] = [];
    const words: string[] = [];
    const redirs: Redirection[] = [];
    for (;;) {
      const before = this.position;
      redirs.push(...this.redirections());
      const token = this.peek();
      if (token?.k !== "word") {
        if (this.position === before) break;
        continue;
      }
      const match = words.length === 0 ? ASSIGNMENT.exec(token.raw) : null;
      if (match !== null) {
        const value = token.raw.slice(match[0].length);
        const array = value.startsWith("(") && value.endsWith(")") ? arrayItems(value) : undefined;
        assigns.push({
          name: match[1] ?? "",
          index: match[2],
          append: match[3] === "+",
          value: array === undefined ? value : "",
          array,
        });
      } else words.push(token.raw);
      this.position++;
    }
    if (assigns.length === 0 && words.length === 0 && redirs.length === 0) this.fail();

    return { t: "simple", assigns, words, redirs };
  }
}

/** The words of an array literal `(a "b c" d)`. */
function arrayItems(literal: string): string[] {
  const inner = literal.slice(1, -1);
  const items: string[] = [];
  let index = 0;
  while (index < inner.length) {
    while (/\s/.test(inner.charAt(index))) index++;
    if (index >= inner.length) break;
    const end = wordEnd(inner, index);
    items.push(inner.slice(index, end));
    index = Math.max(end, index + 1);
  }

  return items;
}

/** Parses a script into its commands, or throws a SyntaxError that names the unexpected token. */
export function parse(source: string): List {
  const parser = new Parser(normalise(lex(source)));
  const list = parser.list(new Set());
  const leftover = parser.list(new Set());
  if (leftover.length > 0) throw new SyntaxError("syntax error near unexpected token");

  return list;
}

/** Splits the raw text of an array literal or `[[ ]]` body into word-sized source pieces. */
export function splitWords(source: string): string[] {
  const words: string[] = [];
  let index = 0;
  while (index < source.length) {
    while (/\s/.test(source.charAt(index))) index++;
    if (index >= source.length) break;
    const char = source.charAt(index);
    if (char === "(" || char === ")") {
      words.push(char);
      index++;
      continue;
    }
    if (source.startsWith("&&", index) || source.startsWith("||", index)) {
      words.push(source.slice(index, index + 2));
      index += 2;
      continue;
    }
    const end = wordEnd(source, index);
    words.push(source.slice(index, end > index ? end : index + 1));
    index = end > index ? end : index + 1;
  }

  return words;
}
