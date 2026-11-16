import { describe, expect, it } from "vitest";
import type { LoadResult } from "isomorphic-claude-code/latest/orchestrator.ts";
import type { FrameMessage } from "isomorphic-claude-code/host/protocol.ts";
import { STARTING_FILES } from "isomorphic-claude-code/host/scenario.ts";
import { assistant, init, lines } from "./stream.fixtures.ts";
import {
  DEFAULT_DRAFT,
  initialState,
  needsLatest,
  reduce,
  type Action,
  type State,
} from "./state.ts";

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
    expect(apply(initialState(), send, finish("", null, ["import: Error: boom"])).status).toBe(
      "no exit (import: Error: boom)",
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

describe("latest mode", () => {
  const latestResult: LoadResult = {
    source: "latest",
    version: "9.9.9",
    bundle: "code",
    assets: { "/$bunfs/x.txt": "x" },
    fromCache: false,
  };
  const buildResult: LoadResult = {
    source: "build",
    version: "1.0.0",
    bundle: "b",
    assets: {},
    reason: { stage: "packument", message: "404" },
  };
  const on: Action = { type: "latest-setting", patch: { enabled: true } };

  it("is off by default, with the public registry and a Linux platform", () => {
    expect(initialState().latest).toEqual({
      enabled: false,
      registry: "https://registry.npmjs.org",
      platform: "linux-x64",
    });
    expect(needsLatest(initialState())).toBe(false);
  });

  it("needs the loader once it is on and nothing has been decided", () => {
    expect(needsLatest(apply(initialState(), on))).toBe(true);
  });

  it("shows the loader's stage in the status and holds the next message while it works", () => {
    const loading = apply(initialState(), on, { type: "latest-start" });

    expect(loading).toMatchObject({ status: "latest: packument", run: null });
    expect(needsLatest(loading)).toBe(false);
    expect(reduce(loading, send)).toBe(loading);
    expect(reduce(loading, { type: "reset" })).toBe(loading);

    const downloading = reduce(loading, {
      type: "latest-progress",
      progress: { kind: "download", read: 5_000_000, total: 10_000_000 },
    });
    expect(downloading.status).toBe("latest: download 5.0 of 10.0 MB");
  });

  it("runs the next message on the latest bundle it loaded", () => {
    const state = apply(
      initialState(),
      on,
      { type: "latest-start" },
      { type: "latest-done", result: latestResult },
      send,
    );

    expect(state.source).toEqual({ kind: "latest", version: "9.9.9", fromCache: false });
    expect(state.run?.bundle).toEqual({ bundle: "code", assets: { "/$bunfs/x.txt": "x" } });
    expect(state.status).toBe("running");
    expect(needsLatest(state)).toBe(false);
  });

  it("runs on the build-time bundle's own address after a fallback, and says why", () => {
    const state = apply(
      initialState(),
      on,
      { type: "latest-start" },
      { type: "latest-done", result: buildResult },
      send,
    );

    expect(state.source).toEqual({
      kind: "fallback",
      version: "1.0.0",
      stage: "packument",
      message: "404",
    });
    expect(state.run).toMatchObject({ bundle: null });
  });

  it("clears the decision when a setting changes, so the next message loads again", () => {
    const decided = apply(
      initialState(),
      on,
      { type: "latest-start" },
      { type: "latest-done", result: latestResult },
    );
    const changed = reduce(decided, { type: "latest-setting", patch: { registry: "http://x" } });

    expect(changed).toMatchObject({ source: null, chosen: null });
    expect(changed.latest.registry).toBe("http://x");
    expect(needsLatest(changed)).toBe(true);
  });

  it("turning latest off leaves messages on the build-time bundle with no source line", () => {
    const state = apply(
      initialState(),
      on,
      { type: "latest-start" },
      { type: "latest-done", result: latestResult },
      { type: "latest-setting", patch: { enabled: false } },
      send,
    );

    expect(state.source).toBeNull();
    expect(state.run?.bundle).toBeNull();
  });

  it("stops the loader: the status says stopped and a late result is ignored", () => {
    const stopped = apply(initialState(), on, { type: "latest-start" }, { type: "stop" });

    expect(stopped).toMatchObject({ status: "stopped", loading: null });
    expect(reduce(stopped, { type: "latest-done", result: latestResult })).toBe(stopped);
    expect(
      reduce(stopped, {
        type: "latest-progress",
        progress: { kind: "download", read: 1, total: undefined },
      }),
    ).toBe(stopped);
  });

  it("reports a loader that could not even read the build-time bundle", () => {
    const failed = apply(
      initialState(),
      on,
      { type: "latest-start" },
      { type: "latest-failed", message: "/version.json answered 404" },
    );

    expect(failed).toMatchObject({ loading: null, status: "latest: /version.json answered 404" });
  });
});
