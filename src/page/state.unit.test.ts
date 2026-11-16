import { describe, expect, it } from "vitest";
import type { FrameMessage } from "./protocol.ts";
import { STARTING_FILES } from "./scenario.ts";
import { assistant, init, lines } from "./stream.fixtures.ts";
import { DEFAULT_DRAFT, initialState, reduce, type Action, type State } from "./state.ts";

const ORIGIN = "http://127.0.0.1:5173";

function apply(state: State, ...actions: readonly Action[]): State {
  return actions.reduce(reduce, state);
}

const send: Action = { type: "send", origin: ORIGIN };

function progress(stdout: string, files: Readonly<Record<string, string>> = {}): Action {
  const message: FrameMessage = { type: "progress", out: { stdout, stderr: "" }, files };

  return { type: "frame", message };
}

function finish(stdout: string, exit: number | null, errors: readonly string[] = []): Action {
  const message: FrameMessage = {
    type: "done",
    out: { stdout, stderr: "err" },
    exit,
    files: { "/work/b.txt": "b" },
    errors: [...errors],
  };

  return { type: "frame", message };
}

describe("reduce", () => {
  it("starts idle with the starting files and the default prompt", () => {
    expect(initialState()).toMatchObject({
      status: "idle",
      files: STARTING_FILES,
      draft: DEFAULT_DRAFT,
      run: null,
      sessionId: null,
    });
  });

  it("sends the draft: a turn, an empty draft, the running status and a run", () => {
    const state = apply(initialState(), send);

    expect(state.turns).toEqual([
      { prompt: DEFAULT_DRAFT, stdout: "", stderr: "", stopped: false },
    ]);
    expect(state).toMatchObject({ draft: "", status: "running", run: { id: 1 } });
    expect(state.run?.scenario.args[1]).toBe(DEFAULT_DRAFT);
  });

  it("does not send an empty draft or a second message while one runs", () => {
    const empty = apply(initialState(), { type: "draft", value: "  " });
    expect(reduce(empty, send)).toBe(empty);
    const running = apply(initialState(), send);
    expect(reduce({ ...running, draft: "more" }, send)).toEqual({ ...running, draft: "more" });
  });

  it("keeps the draft and says why when the port is wrong", () => {
    const state = apply(initialState(), { type: "option", key: "gateway", value: "80" }, send);

    expect(state.status).toBe("the gateway port is a number from 1024 to 65535");
    expect(state).toMatchObject({ run: null, turns: [], draft: DEFAULT_DRAFT });
  });

  it("follows progress, takes the session from the first output and keeps the files", () => {
    const state = apply(initialState(), send, progress(lines(init), { "/work/a.txt": "changed" }));

    expect(state.sessionId).toBe("sess-1");
    expect(state.files).toEqual({ "/work/a.txt": "changed" });
    expect(state.turns[0]?.stdout).toBe(lines(init));
    expect(state.run).not.toBeNull();
  });

  it("finishes with the exit code and the first error, and ends the run", () => {
    const ok = apply(initialState(), send, finish(lines(init), 0));
    expect(ok).toMatchObject({ status: "exit 0", run: null, files: { "/work/b.txt": "b" } });
    expect(ok.turns[0]).toMatchObject({ stderr: "err", stopped: false });

    const failed = apply(initialState(), send, finish("", 1, ["import: " + "x".repeat(300)]));
    expect(failed.status).toBe(`exit 1 (import: ${"x".repeat(152)})`);

    expect(apply(initialState(), send, finish("", null)).status).toBe(
      "no exit: the time limit passed",
    );
  });

  it("resumes the conversation in the next run", () => {
    const state = apply(
      initialState(),
      send,
      finish(lines(init), 0),
      { type: "draft", value: "again" },
      send,
    );

    expect(state.run?.id).toBe(2);
    expect(state.run?.scenario.args.slice(-2)).toEqual(["--resume", "sess-1"]);
    expect(state.run?.scenario.files["/work/b.txt"]).toBe("b");
  });

  it("stops: marks the newest turn, ends the run and keeps the files of the last update", () => {
    const state = apply(initialState(), send, progress("", { "/work/c.txt": "c" }), {
      type: "stop",
    });

    expect(state).toMatchObject({ status: "stopped", run: null, files: { "/work/c.txt": "c" } });
    expect(state.turns[0]?.stopped).toBe(true);
  });

  it("drops the session a stopped first message began, so the next message does not resume it", () => {
    const stopped = apply(initialState(), send, progress(lines(init)), { type: "stop" });
    const next = apply(stopped, { type: "draft", value: "again" }, send);

    expect(stopped.sessionId).toBeNull();
    expect(next.run?.scenario.args).not.toContain("--resume");
  });

  it("keeps the session of an earlier message when a later one is stopped", () => {
    const answered = apply(initialState(), send, progress(lines(init)), finish(lines(init), 0));
    const stopped = apply(answered, { type: "draft", value: "more" }, send, { type: "stop" });

    expect(stopped.sessionId).toBe("sess-1");
  });

  it("ignores a frame message once the run has ended", () => {
    const stopped = apply(initialState(), send, { type: "stop" });

    expect(reduce(stopped, progress(lines(assistant())))).toBe(stopped);
  });

  it("starts a new chat from the starting files and no session, but not while running", () => {
    const used = apply(initialState(), send, finish(lines(init), 0));
    expect(reduce(used, { type: "reset" })).toMatchObject({
      turns: [],
      files: STARTING_FILES,
      sessionId: null,
      status: "idle",
    });
    const running = apply(initialState(), send);
    expect(reduce(running, { type: "reset" })).toBe(running);
  });
});
