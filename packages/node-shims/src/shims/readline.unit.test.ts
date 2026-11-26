import { describe, expect, it } from "vitest";
import EventEmitter from "./events.ts";
import { readline, readlinePromises } from "./readline.ts";

/** A terminal's input that a test types into, recording its raw mode as an interface sets it. */
class TypedInput extends EventEmitter {
  isTTY = true;

  raw = false;

  setRawMode(on: boolean): void {
    this.raw = on;
  }

  type(text: string): void {
    this.emit("data", new TextEncoder().encode(text));
  }
}

/** An output that keeps what is written to it. */
function output(isTTY: boolean): { isTTY: boolean; text: string; write: (text: string) => void } {
  const sink = {
    isTTY,
    text: "",
    write: (text: string) => {
      sink.text += text;
    },
  };

  return sink;
}

describe("readline at a terminal", () => {
  it("asks a question, echoes what is typed with its corrections, and answers with the line", async () => {
    const input = new TypedInput();
    const out = output(true);
    const lines = readline.createInterface({ input, output: out });
    const answer = new Promise<string>((resolve) => {
      lines.question("Paste code here if prompted > ", resolve);
    });
    input.type("abx");
    input.type("\u007fc\r");

    expect(await answer).toBe("abc");
    expect(out.text).toBe("Paste code here if prompted > abx\b \bc\r\n");
    expect(input.raw).toBe(true);
    lines.close();
    expect(input.raw).toBe(false);
  });

  it("passes over an arrow key, ends a line at a carriage return and line feed once, and keeps its prompt", () => {
    const input = new TypedInput();
    const lines = readline.createInterface({ input, output: output(true), prompt: "? " });
    const seen: string[] = [];
    lines.on("line", (line: string) => seen.push(line));
    input.type("a\u001b[Db\r");
    input.type("\nc\n");

    expect(seen).toEqual(["ab", "c"]);
    expect(lines.getPrompt()).toBe("? ");
    lines.setPrompt("> ");
    expect(lines.getPrompt()).toBe("> ");
  });

  it("emits SIGINT for Ctrl+C when listened for, and closes for Ctrl+D on an empty line", () => {
    const input = new TypedInput();
    const lines = readline.createInterface({ input, output: output(true) });
    let interrupted = 0;
    let closed = 0;
    lines.on("SIGINT", () => {
      interrupted += 1;
    });
    lines.on("close", () => {
      closed += 1;
    });
    input.type("\u0003");
    input.type("\u0004");

    expect([interrupted, closed]).toEqual([1, 1]);
  });
});

describe("readline without a terminal", () => {
  it("splits what it reads into lines and yields them to an async iterator until the input ends", async () => {
    const input = new TypedInput();
    const lines = readline.createInterface({ input, output: output(false) });
    input.type("one\r\ntw");
    input.type("o\nthree");
    input.emit("end");
    const seen: string[] = [];
    for await (const line of lines) seen.push(line);

    expect(seen).toEqual(["one", "two", "three"]);
    expect(lines.terminal).toBe(false);
  });

  it("closes an interface with no input at once", async () => {
    const lines = readline.createInterface();
    const seen: string[] = [];
    for await (const line of lines) seen.push(line);

    expect(seen).toEqual([]);
    expect(lines.closed).toBe(true);
  });
});

describe("readline/promises", () => {
  it("answers a question with a promise of the line", async () => {
    const input = new TypedInput();
    const lines = readlinePromises.createInterface({ input, output: output(true) });
    const answer = lines.question("code? ");
    input.type("xyz\r");

    expect(await answer).toBe("xyz");
  });
});

describe("cursor helpers", () => {
  it("write the ANSI sequences Node writes and call back", () => {
    const out = output(true);
    let called = 0;
    const done = (): void => {
      called += 1;
    };
    readline.cursorTo(out, 4, done);
    readline.cursorTo(out, 0, 2);
    readline.moveCursor(out, -2, 1);
    readline.clearLine(out, 0, done);
    readline.clearScreenDown(out);

    expect(out.text).toBe("\u001b[5G\u001b[3;1H\u001b[2D\u001b[1B\u001b[2K\u001b[0J");
    expect(called).toBe(2);
  });
});
