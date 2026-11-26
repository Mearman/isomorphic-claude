/**
 * `readline` and `readline/promises`: an interface that reads lines from its input stream, as Node's does. On a terminal (an output that is a TTY, unless `terminal` says otherwise) it puts the input in raw mode and edits the line itself: what is typed is echoed, Backspace removes the last character, Enter ends the line, Ctrl+C emits `SIGINT` (or closes when nothing listens) and Ctrl+D on an empty line closes. Without a terminal it splits the input at line ends. The cursor helpers write the ANSI sequences Node writes.
 */
import EventEmitter from "./events.ts";

/** What an interface reads from: a stream of bytes or text, with raw mode when it is a terminal. */
interface LineInput {
  on: (event: string, listener: (...args: readonly never[]) => void) => unknown;
  off: (event: string, listener: (...args: readonly never[]) => void) => unknown;
  pause?: () => unknown;
  resume?: () => unknown;
  isTTY?: boolean;
  setRawMode?: (on: boolean) => unknown;
}

/** What an interface writes its prompts and echo to. */
interface LineOutput {
  write: (text: string) => unknown;
  isTTY?: boolean;
}

/** The options of `createInterface`, as Node takes them. */
export interface InterfaceOptions {
  readonly input?: unknown;
  readonly output?: unknown;
  readonly prompt?: string;
  readonly terminal?: boolean;
}

const BACKSPACE = "\u007f";
const CONTROL_H = "\b";
const CONTROL_C = "\u0003";
const CONTROL_D = "\u0004";
const CONTROL_U = "\u0015";
const ESCAPE = "\u001b";
const DEFAULT_PROMPT = "> ";

/** Whether a value has the methods an input stream needs. */
function isInput(value: unknown): value is LineInput {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof Reflect.get(value, "on") === "function" &&
    typeof Reflect.get(value, "off") === "function"
  );
}

/** Whether a value can be written to. */
function isOutput(value: unknown): value is LineOutput {
  return (
    typeof value === "object" && value !== null && typeof Reflect.get(value, "write") === "function"
  );
}

/** A chunk of input as text. */
function textOf(chunk: unknown): string {
  if (typeof chunk === "string") return chunk;
  if (chunk instanceof Uint8Array) return new TextDecoder().decode(chunk);

  return String(chunk);
}

/** What both kinds of interface share: a line reader over an input and an output, as the module comment says. Each kind asks its questions its own way. */
class LineReader extends EventEmitter {
  /** Whether the interface edits lines as a terminal does. */
  readonly terminal: boolean;

  /** The line typed so far, not yet ended. */
  line = "";

  closed = false;

  readonly input: LineInput | undefined;

  readonly output: LineOutput | undefined;

  #prompt: string;

  /** The callback of the question being asked, which the next line answers in place of a `line` event. */
  #answer: ((answer: string) => void) | undefined;

  /** Lines no async iterator has taken yet, and the iterators waiting for one. */
  readonly #queued: string[] = [];

  readonly #waiting: ((result: IteratorResult<string>) => void)[] = [];

  /** Input not yet split into lines, when there is no terminal. */
  #pending = "";

  /** Whether the last character typed at a terminal was a carriage return, so a line feed after it ends no second line. */
  #afterReturn = false;

  readonly #onData = (chunk: unknown): void => {
    const text = textOf(chunk);
    if (this.terminal) this.#type(text);
    else this.#split(text);
  };

  readonly #onEnd = (): void => {
    if (!this.terminal && this.#pending !== "") this.#emitLine(this.#pending);
    this.#pending = "";
    this.close();
  };

  constructor(options: InterfaceOptions = {}) {
    super();
    this.input = isInput(options.input) ? options.input : undefined;
    this.output = isOutput(options.output) ? options.output : undefined;
    this.#prompt = options.prompt ?? DEFAULT_PROMPT;
    this.terminal = options.terminal ?? this.output?.isTTY === true;
    if (this.input === undefined) {
      // An interface with nothing to read has already reached the end of its input.
      setTimeout(() => {
        this.close();
      }, 0);

      return;
    }
    if (this.terminal) this.input.setRawMode?.(true);
    this.input.on("data", this.#onData);
    this.input.on("end", this.#onEnd);
    this.input.resume?.();
  }

  /** Writes `query` and gives the next line to `answer` in place of a `line` event. */
  protected ask(query: string, answer: (line: string) => void): void {
    this.#answer = answer;
    this.output?.write(query);
  }

  getPrompt(): string {
    return this.#prompt;
  }

  setPrompt(prompt: string): void {
    this.#prompt = prompt;
  }

  /** Writes the prompt and what is typed so far. */
  prompt(): void {
    if (!this.closed) this.output?.write(`${this.#prompt}${this.line}`);
  }

  /** Takes `data` as if it were typed (on a terminal) or read (without one). */
  write(data: unknown): void {
    if (this.closed || data === undefined || data === null) return;
    this.#onData(data);
  }

  pause(): this {
    this.input?.pause?.();
    this.emit("pause");

    return this;
  }

  resume(): this {
    this.input?.resume?.();
    this.emit("resume");

    return this;
  }

  /** Where the cursor stands in the line being typed. */
  getCursorPos(): { rows: number; cols: number } {
    return { rows: 0, cols: this.#prompt.length + this.line.length };
  }

  /** Stops reading, leaves raw mode, ends every async iterator and emits `close`, once. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.input !== undefined) {
      this.input.off("data", this.#onData);
      this.input.off("end", this.#onEnd);
      if (this.terminal) this.input.setRawMode?.(false);
    }
    for (const waiting of this.#waiting.splice(0)) waiting({ value: undefined, done: true });
    this.emit("close");
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<string> {
    const iterator: AsyncIterableIterator<string> = {
      next: async () => {
        const queued = this.#queued.shift();
        if (queued !== undefined) return Promise.resolve({ value: queued, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });

        return new Promise<IteratorResult<string>>((resolve) => {
          this.#waiting.push(resolve);
        });
      },
      return: async () => {
        this.close();

        return Promise.resolve({ value: undefined, done: true });
      },
      [Symbol.asyncIterator]: () => iterator,
    };

    return iterator;
  }

  /** Gives a finished line to the question being asked, else to `line` listeners and async iterators. */
  #emitLine(line: string): void {
    const answer = this.#answer;
    if (answer !== undefined) {
      this.#answer = undefined;
      answer(line);

      return;
    }
    this.emit("line", line);
    const waiting = this.#waiting.shift();
    if (waiting === undefined) this.#queued.push(line);
    else waiting({ value: line, done: false });
  }

  /** Splits input with no terminal into lines, keeping an unended last part for the next chunk. */
  #split(text: string): void {
    const parts = `${this.#pending}${text}`.split("\n");
    this.#pending = parts.pop() ?? "";
    for (const part of parts) this.#emitLine(part.endsWith("\r") ? part.slice(0, -1) : part);
  }

  /** Edits the line with what was typed at a terminal, echoing it. An escape sequence (an arrow key and the like) is passed over. */
  #type(text: string): void {
    let index = 0;
    while (index < text.length && !this.closed) {
      const char = text.charAt(index);
      index += 1;
      const afterReturn = this.#afterReturn;
      this.#afterReturn = char === "\r";
      if (char === ESCAPE) {
        // A CSI sequence ends at its first byte from @ to ~; a lone escape is one character.
        if (text.charAt(index) === "[") {
          index += 1;
          while (index < text.length && !/[@-~]/u.test(text.charAt(index))) index += 1;
          index += 1;
        }
      } else if (char === "\r" || char === "\n") {
        if (char === "\n" && afterReturn) continue;
        const line = this.line;
        this.line = "";
        this.output?.write("\r\n");
        this.#emitLine(line);
      } else if (char === BACKSPACE || char === CONTROL_H) {
        if (this.line !== "") {
          this.line = this.line.slice(0, -1);
          this.output?.write("\b \b");
        }
      } else if (char === CONTROL_U) {
        this.output?.write("\b \b".repeat(this.line.length));
        this.line = "";
      } else if (char === CONTROL_C) {
        if (this.listenerCount("SIGINT") > 0) this.emit("SIGINT");
        else this.close();
      } else if (char === CONTROL_D) {
        if (this.line === "") this.close();
      } else if (char >= " ") {
        this.line += char;
        this.output?.write(char);
      }
    }
  }
}

/** The interface Node's `readline` makes: `question` calls back with the answer. */
export class Interface extends LineReader {
  /** Writes `query` and calls `answer` with the next line in place of a `line` event; the options argument of Node's form is accepted and not read. */
  question(query: string, second?: unknown, third?: unknown): void {
    const answer = typeof second === "function" ? second : third;
    if (this.closed || typeof answer !== "function") return;
    this.ask(query, (line) => {
      Reflect.apply(answer, undefined, [line]);
    });
  }
}

/** The interface Node's `readline/promises` makes: `question` returns the answer. */
export class PromisesInterface extends LineReader {
  /** Writes `query` and resolves with the next line; rejects at once when the interface is closed. */
  async question(query: string): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      if (this.closed) {
        reject(new Error("readline was closed"));

        return;
      }
      this.ask(query, resolve);
    });
  }
}

/** Node's two ways to call `createInterface`: an options object, or the input, the output, a completer and the terminal flag. */
function optionsOf(args: readonly unknown[]): InterfaceOptions {
  const [first, output, , terminal] = args;
  if (isInput(first) || args.length > 1) {
    return {
      input: first,
      output,
      ...(typeof terminal === "boolean" ? { terminal } : {}),
    };
  }
  if (typeof first !== "object" || first === null) return {};
  const prompt: unknown = Reflect.get(first, "prompt");
  const isTerminal: unknown = Reflect.get(first, "terminal");

  return {
    input: Reflect.get(first, "input"),
    output: Reflect.get(first, "output"),
    ...(typeof prompt === "string" ? { prompt } : {}),
    ...(typeof isTerminal === "boolean" ? { terminal: isTerminal } : {}),
  };
}

/** Calls a cursor helper's callback, as Node does after the write. */
function wrote(stream: unknown, text: string, done: unknown): boolean {
  if (isOutput(stream)) stream.write(text);
  if (typeof done === "function") Reflect.apply(done, undefined, []);

  return true;
}

/** Moves the cursor to column `x` and, when given, row `y`, counted from zero. */
function cursorTo(stream: unknown, x: number, y?: unknown, done?: unknown): boolean {
  const callback = typeof y === "function" ? y : done;
  const sequence =
    typeof y === "number"
      ? `${ESCAPE}[${String(y + 1)};${String(x + 1)}H`
      : `${ESCAPE}[${String(x + 1)}G`;

  return wrote(stream, sequence, callback);
}

/** Moves the cursor `dx` columns and `dy` rows from where it stands. */
function moveCursor(stream: unknown, dx: number, dy: number, done?: unknown): boolean {
  const horizontal =
    dx < 0 ? `${ESCAPE}[${String(-dx)}D` : dx > 0 ? `${ESCAPE}[${String(dx)}C` : "";
  const vertical = dy < 0 ? `${ESCAPE}[${String(-dy)}A` : dy > 0 ? `${ESCAPE}[${String(dy)}B` : "";

  return wrote(stream, `${horizontal}${vertical}`, done);
}

/** Clears to the left of the cursor (`dir` below zero), to its right (above zero) or the whole line (zero). */
function clearLine(stream: unknown, dir: number, done?: unknown): boolean {
  const code = dir < 0 ? "1" : dir > 0 ? "0" : "2";

  return wrote(stream, `${ESCAPE}[${code}K`, done);
}

/** Clears from the cursor to the end of the screen. */
function clearScreenDown(stream: unknown, done?: unknown): boolean {
  return wrote(stream, `${ESCAPE}[0J`, done);
}

/** `readline`. */
export const readline = {
  Interface,
  createInterface: (...args: readonly unknown[]): Interface => new Interface(optionsOf(args)),
  // Keypress events are the terminal shims' own: the CLI's renderer reads raw input itself.
  emitKeypressEvents: (): void => undefined,
  clearLine,
  clearScreenDown,
  cursorTo,
  moveCursor,
};

/** `readline/promises`. */
export const readlinePromises = {
  Interface: PromisesInterface,
  createInterface: (...args: readonly unknown[]): PromisesInterface =>
    new PromisesInterface(optionsOf(args)),
};
