import { describe, expect, it } from "vitest";
import {
  assistant,
  delta,
  done,
  init,
  lines,
  messageStart,
  toolResult,
  toolUse,
} from "./stream.fixtures.ts";
import { argSummary, parseOutput, resultText, sessionIdOf } from "./output.ts";

describe("sessionIdOf", () => {
  it("reads the session of the first line that has one", () => {
    expect(sessionIdOf(lines(init, done))).toBe("sess-1");
  });

  it("skips lines that are not JSON and gives null when none has a session", () => {
    expect(sessionIdOf("warning\n{}\n")).toBeNull();
  });
});

describe("argSummary", () => {
  it("prefers the file path, then the path, pattern, command and URL", () => {
    expect(argSummary({ file_path: "/work/a.txt", command: "ls" })).toBe("/work/a.txt");
    expect(argSummary({ command: "ls", url: "u" })).toBe("ls");
  });

  it("puts the argument on one line and cuts it", () => {
    expect(argSummary({ command: "a\n  b" })).toBe("a b");
    expect(argSummary({ command: "x".repeat(500) })).toHaveLength(120);
  });

  it("is empty for an input with none of those fields", () => {
    expect(argSummary({ other: 1 })).toBe("");
    expect(argSummary("text")).toBe("");
  });
});

describe("resultText", () => {
  it("returns a string, joins blocks by their text and writes anything else as JSON", () => {
    expect(resultText("plain")).toBe("plain");
    expect(resultText([{ type: "text", text: "one" }, { n: 2 }])).toBe('one\n{"n":2}');
    expect(resultText({ a: 1 })).toBe('{"a":1}');
    expect(resultText(undefined)).toBe("");
  });
});

describe("parseOutput", () => {
  it("shows text, then a tool call with its answer, then the result line", () => {
    const parsed = parseOutput(
      lines(
        init,
        assistant(
          { type: "text", text: "  Reading.  " },
          toolUse("t1", "Read", { file_path: "/work/a.txt" }),
        ),
        toolResult("t1", "alpha line"),
        assistant({ type: "text", text: "The second line is second line." }),
        done,
      ),
    );

    expect(parsed.items).toEqual([
      { kind: "text", text: "Reading." },
      {
        kind: "tool",
        id: "t1",
        name: "Read",
        summary: "/work/a.txt",
        status: "ok",
        output: "alpha line",
      },
      { kind: "text", text: "The second line is second line." },
    ]);
    expect(parsed.result).toEqual({ failed: false, text: "done in 2.5 s, 3 turns" });
  });

  it("marks a tool call without an answer as pending and one answered with an error as an error", () => {
    const parsed = parseOutput(
      lines(
        assistant(
          toolUse("a", "Bash", { command: "ls" }),
          toolUse("b", "Edit", { file_path: "/f" }),
        ),
        toolResult("b", "no such file", true),
      ),
    );

    expect(parsed.items).toMatchObject([
      { status: "pending", output: "running" },
      { status: "error", output: "no such file" },
    ]);
  });

  it("keeps streamed text as the partial message until the full message arrives", () => {
    const streaming = lines(messageStart, delta("Hel"), delta("lo "));
    expect(parseOutput(streaming).partial).toBe("Hello");
    expect(parseOutput(streaming + lines(assistant({ type: "text", text: "Hello" }))).partial).toBe(
      "",
    );
    expect(parseOutput(streaming + lines(messageStart, delta("Next"))).partial).toBe("Next");
  });

  it("reports a failed result with its reason", () => {
    const failed = { type: "result", subtype: "error_max_turns", is_error: true };

    expect(parseOutput(lines(failed)).result).toEqual({
      failed: true,
      text: "failed: error_max_turns",
    });
    expect(
      parseOutput(lines({ ...failed, result: [{ type: "text", text: "boom" }] })).result?.text,
    ).toBe("failed: boom");
  });

  it("keeps lines that are not JSON as notes and ignores events of other types and blocks it does not show", () => {
    const parsed = parseOutput(
      `crash at line 3\n${lines({ type: "rate_limit" }, assistant({ type: "thinking", thinking: "hm" }), 7)}`,
    );

    expect(parsed.notes).toEqual(["crash at line 3"]);
    expect(parsed.items).toEqual([]);
  });
});
