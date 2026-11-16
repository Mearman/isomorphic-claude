/**
 * Shell arithmetic: the expression language of `$(( ))`, `(( ))`, `let` and array subscripts. Integers only, with C precedence and assignment operators; names read and write through the callbacks the interpreter gives.
 */

/** How an expression reads and writes shell variables. */
export interface ArithmeticScope {
  read: (name: string) => string;
  write: (name: string, value: number) => void;
}

const BINARY_LEVELS: readonly (readonly string[])[] = [
  ["||"],
  ["&&"],
  ["|"],
  ["^"],
  ["&"],
  ["==", "!="],
  ["<=", ">=", "<", ">"],
  ["<<", ">>"],
  ["+", "-"],
  ["*", "/", "%"],
];
const ASSIGNMENTS = ["<<=", ">>=", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "="];
const NUMBER = /^(0[xX][0-9a-fA-F]+|[0-9]+#[0-9a-zA-Z]+|[0-9]+)/;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*/;
const MAX_DEPTH = 32;

/** The value of an integer literal in shell notation: decimal, `0x` hexadecimal, leading-zero octal or `base#digits`. */
function literal(text: string): number {
  if (/^0[xX]/.test(text)) return Number.parseInt(text.slice(2), 16);
  const based = /^([0-9]+)#(.+)$/.exec(text);
  if (based !== null) return Number.parseInt(based[2] ?? "", Number(based[1]));
  if (/^0[0-7]+$/.test(text)) return Number.parseInt(text, 8);

  return Number(text);
}

class Evaluator {
  private position = 0;

  private readonly source: string;

  private readonly scope: ArithmeticScope;

  private readonly depth: number;

  constructor(source: string, scope: Readonly<ArithmeticScope>, depth: number) {
    this.source = source;
    this.scope = scope;
    this.depth = depth;
  }

  private skip(): void {
    while (/\s/.test(this.source.charAt(this.position))) this.position++;
  }

  private take(operator: string): boolean {
    this.skip();
    if (!this.source.startsWith(operator, this.position)) return false;
    this.position += operator.length;

    return true;
  }

  /** Whether the next characters are `operator` and not the start of a longer one (`|` before `||`). */
  private peekOperator(operator: string, longer: readonly string[]): boolean {
    this.skip();
    if (!this.source.startsWith(operator, this.position)) return false;

    return !longer.some(
      (candidate) =>
        candidate.length > operator.length &&
        candidate.startsWith(operator) &&
        this.source.startsWith(candidate, this.position),
    );
  }

  finish(): number {
    const value = this.comma();
    this.skip();
    if (this.position < this.source.length) {
      throw new SyntaxError(`${this.source}: syntax error in expression`);
    }

    return value;
  }

  private comma(): number {
    let value = this.assignment();
    while (this.take(",")) value = this.assignment();

    return value;
  }

  private assignment(): number {
    this.skip();
    const start = this.position;
    const target = this.lvalue();
    if (target !== undefined) {
      this.skip();
      const operator = ASSIGNMENTS.find(
        (candidate) =>
          this.source.startsWith(candidate, this.position) &&
          !(candidate === "=" && this.source.startsWith("==", this.position)),
      );
      if (operator !== undefined) {
        this.position += operator.length;
        const right = this.assignment();
        const result =
          operator === "="
            ? right
            : this.apply(operator.slice(0, -1), Number(this.scope.read(target) || 0), right);
        this.scope.write(target, result);

        return result;
      }
    }
    this.position = start;

    return this.conditional();
  }

  /** A variable name, with an optional subscript, at the current position; undefined without consuming when there is none. */
  private lvalue(): string | undefined {
    const rest = this.source.slice(this.position);
    const match = IDENTIFIER.exec(rest);
    if (match === null) return undefined;
    const end = match[0].length;
    if (rest.charAt(end) === "[") {
      let depth = 0;
      let index = end;
      while (index < rest.length) {
        if (rest.charAt(index) === "[") depth++;
        else if (rest.charAt(index) === "]" && --depth === 0) break;
        index++;
      }
      const inner = rest.slice(end + 1, index);
      const subscript = new Evaluator(inner, this.scope, this.depth + 1).finish();
      this.position += index + 1;

      return `${match[0]}[${String(subscript)}]`;
    }
    this.position += end;

    return match[0];
  }

  private conditional(): number {
    const condition = this.binary(0);
    if (!this.take("?")) return condition;
    const yes = this.assignment();
    if (!this.take(":")) throw new SyntaxError(`${this.source}: expected ':'`);
    const no = this.assignment();

    return condition === 0 ? no : yes;
  }

  private binary(level: number): number {
    const operators = BINARY_LEVELS[level];
    if (operators === undefined) return this.unary();
    let left = this.binary(level + 1);
    for (;;) {
      const all = BINARY_LEVELS.flat();
      const operator = operators.find((candidate) => this.peekOperator(candidate, all));
      if (operator === undefined || this.followedByAssignment(operator)) return left;
      this.position += operator.length;
      const right = this.binary(level + 1);
      left = this.apply(operator, left, right);
    }
  }

  /** Whether `operator` is the start of a compound assignment such as `+=`. */
  private followedByAssignment(operator: string): boolean {
    return (
      this.source.charAt(this.position + operator.length) === "=" &&
      !["==", "!=", "<=", ">="].includes(operator) &&
      !["<", ">", "="].includes(operator)
    );
  }

  private apply(operator: string, left: number, right: number): number {
    switch (operator) {
      case "||":
        return left !== 0 || right !== 0 ? 1 : 0;
      case "&&":
        return left !== 0 && right !== 0 ? 1 : 0;
      case "|":
        return left | right;
      case "^":
        return left ^ right;
      case "&":
        return left & right;
      case "==":
        return left === right ? 1 : 0;
      case "!=":
        return left !== right ? 1 : 0;
      case "<=":
        return left <= right ? 1 : 0;
      case ">=":
        return left >= right ? 1 : 0;
      case "<":
        return left < right ? 1 : 0;
      case ">":
        return left > right ? 1 : 0;
      case "<<":
        return left << right;
      case ">>":
        return left >> right;
      case "+":
        return left + right;
      case "-":
        return left - right;
      case "*":
        return left * right;
      case "**":
        return left ** right;
      case "/":
      case "%":
        if (right === 0) throw new RangeError("division by 0");

        return operator === "/" ? Math.trunc(left / right) : left % right;
      default:
        throw new SyntaxError(`${this.source}: unknown operator ${operator}`);
    }
  }

  private unary(): number {
    this.skip();
    if (this.take("++") || this.take("--")) {
      const operator = this.source.slice(this.position - 2, this.position);
      const target = this.lvalue();
      if (target === undefined) throw new SyntaxError(`${this.source}: syntax error`);
      const value = Number(this.scope.read(target) || 0) + (operator === "++" ? 1 : -1);
      this.scope.write(target, value);

      return value;
    }
    if (this.take("!")) return this.unary() === 0 ? 1 : 0;
    if (this.take("~")) return ~this.unary();
    if (this.take("-")) return -this.unary();
    if (this.take("+")) return this.unary();

    return this.power();
  }

  private power(): number {
    const base = this.postfix();
    if (this.peekOperator("**", [])) {
      this.position += 2;

      return this.apply("**", base, this.unary());
    }

    return base;
  }

  private postfix(): number {
    this.skip();
    if (this.take("(")) {
      const value = this.comma();
      if (!this.take(")")) throw new SyntaxError(`${this.source}: missing ')'`);

      return value;
    }
    const number = NUMBER.exec(this.source.slice(this.position));
    if (number !== null) {
      this.position += number[0].length;

      return literal(number[0]);
    }
    const target = this.lvalue();
    if (target === undefined)
      throw new SyntaxError(`${this.source}: syntax error: operand expected`);
    const text = this.scope.read(target);
    let value = 0;
    if (text.trim() !== "") {
      if (this.depth > MAX_DEPTH)
        throw new RangeError(`${target}: expression recursion level exceeded`);
      value = /^-?[0-9]+$/.test(text.trim())
        ? literal(text.trim().replace(/^(-?)0*(?=[0-9])/, "$1") || "0")
        : new Evaluator(text, this.scope, this.depth + 1).finish();
    }
    this.skip();
    if (
      this.source.startsWith("++", this.position) ||
      this.source.startsWith("--", this.position)
    ) {
      const step = this.source.startsWith("++", this.position) ? 1 : -1;
      this.position += 2;
      this.scope.write(target, value + step);
    }

    return value;
  }
}

/** Evaluates an arithmetic expression; an empty expression is 0. Throws SyntaxError or RangeError for a malformed one or a division by zero. */
export function evaluateArithmetic(expression: string, scope: Readonly<ArithmeticScope>): number {
  if (expression.trim() === "") return 0;

  return new Evaluator(expression, scope, 0).finish();
}
