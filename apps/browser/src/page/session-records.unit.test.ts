import { describe, expect, it } from "vitest";
import { parseOutput } from "./output.ts";
import { recordedSince, recordIds } from "./session-records.ts";

const PATH = "/home/user/.claude/projects/-work/s1.jsonl";

let count = 0;
/** One record line of session `s1`, at the next second. */
function record(fields: Readonly<Record<string, unknown>>): string {
  count += 1;

  return JSON.stringify({
    uuid: `u${String(count)}`,
    sessionId: "s1",
    timestamp: `2026-01-01T00:00:${String(count).padStart(2, "0")}Z`,
    isSidechain: false,
    ...fields,
  });
}

const said = (content: unknown, more: Readonly<Record<string, unknown>> = {}): string =>
  record({ type: "user", message: { role: "user", content }, ...more });
const replied = (...content: readonly unknown[]): string =>
  record({ type: "assistant", message: { role: "assistant", content } });

describe("recordedSince", () => {
  it("reads each message with its tool calls, their results, the reply and how long it took", () => {
    const files = {
      [PATH]: [
        record({ type: "mode" }),
        said("run it"),
        replied({ type: "tool_use", id: "t1", name: "Bash", input: { command: "echo a" } }),
        said([{ type: "tool_result", tool_use_id: "t1", content: "a" }]),
        replied({ type: "text", text: "done it" }),
        record({ type: "system", subtype: "turn_duration", durationMs: 1500 }),
        said("again"),
        '{"half a li',
      ].join("\n"),
    };
    const { turns, sessionId } = recordedSince(files, new Set());

    expect(sessionId).toBe("s1");
    expect(turns.map(({ prompt }) => prompt)).toEqual(["run it", "again"]);
    const parsed = parseOutput(turns[0]?.stdout ?? "");
    expect(parsed.items).toEqual([
      { kind: "tool", id: "t1", name: "Bash", summary: "echo a", status: "ok", output: "a" },
      { kind: "text", text: "done it" },
    ]);
    expect(parsed.result).toEqual({ failed: false, text: "done in 1.5 s, 2 turns" });
  });

  it("leaves out what was there before the run, a subagent's records and the CLI's own notes", () => {
    const before = { [PATH]: said("old") };
    const files = {
      [PATH]: [
        before[PATH],
        said("caveat", { isMeta: true }),
        said("summary", { isCompactSummary: true }),
        said("inner", { isSidechain: true }),
        said("<local-command-stdout>x</local-command-stdout>"),
        said("<command-name>/init</command-name><command-args>now</command-args>"),
      ].join("\n"),
      "/home/user/.claude/projects/-work/s1/subagents/agent-a.jsonl": said("nested"),
      "/work/notes.jsonl": said("a file of the project"),
    };

    expect(recordedSince(files, recordIds(before)).turns.map(({ prompt }) => prompt)).toEqual([
      "/init now",
    ]);
  });

  it("marks a turn the person interrupted as stopped", () => {
    const files = {
      [PATH]: [said("long"), said([{ type: "text", text: "[Request interrupted by user]" }])].join(
        "\n",
      ),
    };

    expect(recordedSince(files, new Set()).turns).toEqual([
      { prompt: "long", stdout: "", stderr: "", stopped: true },
    ]);
  });

  it("has no session when the run recorded no message", () => {
    expect(recordedSince({ [PATH]: record({ type: "mode" }) }, new Set())).toEqual({
      turns: [],
      sessionId: null,
    });
  });
});
