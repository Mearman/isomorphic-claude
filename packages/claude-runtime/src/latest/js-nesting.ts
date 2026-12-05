/**
 * Zero-dependency lexical scanner classifying whether character offsets in ESM source sit inside any function body (declaration, expression, method, block arrow, or concise arrow).
 */

const TWO_CHARS = 2;
const KEYWORD_PREFIX_LENGTH = 3;
const IDENTIFIER_START = /[A-Za-z_$]/u;
const IDENTIFIER_PART = /[\w$]/u;
const NUMBER_START = /[0-9]/u;
const NUMBER_PART = /[\w.]/u;
const REGEX_FLAG = /[a-z]/iu;

const REGEX_PREV_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "in",
  "of",
  "instanceof",
  "typeof",
  "void",
  "delete",
  "new",
  "yield",
  "await",
  "else",
  "do",
  "export",
  "default",
]);

const CONTROL_KEYWORDS = new Set(["if", "while", "for", "with", "switch", "catch"]);

const REGEX_PREV_PUNCT = new Set([
  "(",
  "[",
  "{",
  ",",
  ";",
  ":",
  "?",
  "=",
  "!",
  "&",
  "|",
  "^",
  "~",
  "+",
  "-",
  "*",
  "%",
  "<",
  ">",
  "=>",
]);

type StackFrame =
  | { readonly kind: "brace"; readonly isFunc: boolean; readonly isTemplateExpr: boolean }
  | { readonly kind: "paren"; readonly isControl: boolean }
  | { readonly kind: "bracket" }
  | { readonly kind: "concise-arrow" };

/** Whether a `/` at the current parser position begins a RegExp literal rather than division. */
function canStartRegex(prevToken: string, prevWasControlParenClose: boolean): boolean {
  if (prevToken === "" || REGEX_PREV_PUNCT.has(prevToken)) return true;
  if (prevToken.startsWith("kw:")) {
    return REGEX_PREV_KEYWORDS.has(prevToken.slice(KEYWORD_PREFIX_LENGTH));
  }

  return prevToken === ")" && prevWasControlParenClose;
}

class JsNestingScanner {
  private readonly source: string;

  private readonly sorted: readonly number[];

  private readonly result = new Map<number, boolean>();

  private readonly stack: StackFrame[] = [];

  private nextTarget = 0;

  private index = 0;

  private funcDepth = 0;

  private prevToken = "";

  private prevWasControlParenClose = false;

  private prevArrow = false;

  constructor(source: string, sorted: readonly number[]) {
    this.source = source;
    this.sorted = sorted;
  }

  run(): ReadonlyMap<number, boolean> {
    while (this.index < this.source.length && this.nextTarget < this.sorted.length) {
      this.flushTargetsUpTo(this.index);
      if (this.nextTarget >= this.sorted.length) break;
      this.step();
    }
    this.flushTargetsUpTo(this.source.length);

    return this.result;
  }

  private flushTargetsUpTo(pos: number): void {
    while (this.nextTarget < this.sorted.length) {
      const offset = this.sorted[this.nextTarget];
      if (offset === undefined || offset > pos) break;
      this.result.set(offset, this.funcDepth > 0);
      this.nextTarget += 1;
    }
  }

  private popConciseArrows(): void {
    while (this.stack.length > 0 && this.stack[this.stack.length - 1]?.kind === "concise-arrow") {
      this.stack.pop();
      this.funcDepth -= 1;
    }
  }

  private resetTransition(prevToken: string, prevWasControlParenClose = false): void {
    this.prevToken = prevToken;
    this.prevArrow = false;
    this.prevWasControlParenClose = prevWasControlParenClose;
  }

  private skipLineComment(): void {
    this.index += TWO_CHARS;
    while (this.index < this.source.length && this.source[this.index] !== "\n") {
      this.index += 1;
    }
  }

  private skipBlockComment(): void {
    this.index += TWO_CHARS;
    while (
      this.index < this.source.length &&
      !(this.source[this.index] === "*" && this.source[this.index + 1] === "/")
    ) {
      this.index += 1;
    }
    this.index = Math.min(this.source.length, this.index + TWO_CHARS);
  }

  private skipQuotedString(quote: string): void {
    this.index += 1;
    while (this.index < this.source.length) {
      if (this.source[this.index] === "\\") {
        this.index += TWO_CHARS;
        continue;
      }
      if (this.source[this.index] === quote) {
        this.index += 1;
        break;
      }
      this.index += 1;
    }
    this.resetTransition("str");
  }

  private readTemplateSegment(): void {
    while (this.index < this.source.length && this.nextTarget < this.sorted.length) {
      this.flushTargetsUpTo(this.index);
      const ch = this.source[this.index];
      if (ch === "\\") {
        this.index += TWO_CHARS;
        continue;
      }
      if (ch === "`") {
        this.index += 1;
        this.resetTransition("str");

        return;
      }
      if (ch === "$" && this.source[this.index + 1] === "{") {
        this.index += TWO_CHARS;
        this.stack.push({ kind: "brace", isFunc: false, isTemplateExpr: true });
        this.resetTransition("{");

        return;
      }
      this.index += 1;
    }
  }

  private skipSlashOrRegex(): void {
    if (!canStartRegex(this.prevToken, this.prevWasControlParenClose)) {
      const isAssign = this.source[this.index + 1] === "=";
      this.index += isAssign ? TWO_CHARS : 1;
      this.resetTransition(isAssign ? "=" : "/");

      return;
    }

    this.index += 1;
    let inClass = false;
    while (this.index < this.source.length) {
      const rc = this.source[this.index];
      if (rc === "\\") {
        this.index += TWO_CHARS;
        continue;
      }
      if (rc === "[") {
        inClass = true;
      } else if (rc === "]") {
        inClass = false;
      } else if (rc === "/" && !inClass) {
        this.index += 1;
        break;
      }
      this.index += 1;
    }
    while (this.index < this.source.length && REGEX_FLAG.test(this.source[this.index] ?? "")) {
      this.index += 1;
    }
    this.resetTransition("regex");
  }

  private consumeOpenBrace(): void {
    this.index += 1;
    let isFunc = false;
    const top = this.stack[this.stack.length - 1];
    if (this.prevArrow && top?.kind === "concise-arrow") {
      this.stack.pop();
      this.funcDepth -= 1;
      isFunc = true;
    } else if (this.prevToken === ")" && !this.prevWasControlParenClose) {
      isFunc = true;
    }
    if (isFunc) this.funcDepth += 1;
    this.stack.push({ kind: "brace", isFunc, isTemplateExpr: false });
    this.resetTransition("{");
  }

  private consumeCloseBrace(): void {
    this.popConciseArrows();
    this.index += 1;
    const top = this.stack.pop();
    if (top?.kind === "brace") {
      if (top.isFunc) this.funcDepth -= 1;
      if (top.isTemplateExpr) {
        this.resetTransition("}");
        this.readTemplateSegment();

        return;
      }
    }
    this.resetTransition("}");
  }

  private consumeIdentifier(): void {
    const start = this.index;
    this.index += 1;
    while (this.index < this.source.length && IDENTIFIER_PART.test(this.source[this.index] ?? "")) {
      this.index += 1;
    }
    const word = this.source.slice(start, this.index);
    if (this.prevToken === ".") {
      this.resetTransition("id");
    } else if (CONTROL_KEYWORDS.has(word) || REGEX_PREV_KEYWORDS.has(word)) {
      this.resetTransition(`kw:${word}`);
    } else {
      this.resetTransition("id");
    }
  }

  private consumePunctuation(ch: string): void {
    if (ch === "=" && this.source[this.index + 1] === ">") {
      this.index += TWO_CHARS;
      this.prevToken = "=>";
      this.prevArrow = true;
      this.prevWasControlParenClose = false;
      this.stack.push({ kind: "concise-arrow" });
      this.funcDepth += 1;

      return;
    }
    if (ch === "{") {
      this.consumeOpenBrace();

      return;
    }
    if (ch === "}") {
      this.consumeCloseBrace();

      return;
    }
    if (ch === "(") {
      this.index += 1;
      const isControl =
        this.prevToken.startsWith("kw:") &&
        CONTROL_KEYWORDS.has(this.prevToken.slice(KEYWORD_PREFIX_LENGTH));
      this.stack.push({ kind: "paren", isControl });
      this.resetTransition("(");

      return;
    }
    if (ch === ")") {
      this.popConciseArrows();
      this.index += 1;
      const top = this.stack.pop();
      this.resetTransition(")", top?.kind === "paren" && top.isControl);

      return;
    }
    if (ch === "[") {
      this.index += 1;
      this.stack.push({ kind: "bracket" });
      this.resetTransition("[");

      return;
    }
    if (ch === "]") {
      this.popConciseArrows();
      this.index += 1;
      if (this.stack[this.stack.length - 1]?.kind === "bracket") this.stack.pop();
      this.resetTransition("]");

      return;
    }
    if (ch === "," || ch === ";") {
      this.popConciseArrows();
      this.index += 1;
      this.resetTransition(ch);

      return;
    }
    if (
      (ch === "+" && this.source[this.index + 1] === "+") ||
      (ch === "-" && this.source[this.index + 1] === "-")
    ) {
      this.index += TWO_CHARS;
      this.resetTransition(`${ch}${ch}`);

      return;
    }
    this.index += 1;
    this.resetTransition(ch);
  }

  private step(): void {
    const ch = this.source[this.index];
    if (ch === undefined) return;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f" || ch === "\v") {
      this.index += 1;

      return;
    }
    if (ch === "/" && this.source[this.index + 1] === "/") {
      this.skipLineComment();

      return;
    }
    if (ch === "/" && this.source[this.index + 1] === "*") {
      this.skipBlockComment();

      return;
    }
    if (ch === '"' || ch === "'") {
      this.skipQuotedString(ch);

      return;
    }
    if (ch === "`") {
      this.index += 1;
      this.resetTransition("str");
      this.readTemplateSegment();

      return;
    }
    if (ch === "/") {
      this.skipSlashOrRegex();

      return;
    }
    if (IDENTIFIER_START.test(ch)) {
      this.consumeIdentifier();

      return;
    }
    if (NUMBER_START.test(ch)) {
      this.index += 1;
      while (this.index < this.source.length && NUMBER_PART.test(this.source[this.index] ?? "")) {
        this.index += 1;
      }
      this.resetTransition("num");

      return;
    }
    this.consumePunctuation(ch);
  }
}

/**
 * Classifies each character offset in `offsets` as `true` if enclosed by any function body or `false` if executed at module top level.
 */
export function classifyOffsetsInFunctions(
  source: string,
  offsets: readonly number[],
): ReadonlyMap<number, boolean> {
  const sorted = [...new Set(offsets)].sort((left, right) => left - right);
  if (sorted.length === 0) return new Map();

  return new JsNestingScanner(source, sorted).run();
}
