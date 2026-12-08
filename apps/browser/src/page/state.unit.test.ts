import { describe, expect, it } from "vitest";
import { CLAUDE_VERSIONS } from "claude-runtime/latest/versions.ts";
import type { LoadResult } from "claude-runtime/latest/orchestrator.ts";
import type { FrameMessage } from "claude-runtime/host/protocol.ts";
import { defaultOptions, STARTING_FILES } from "claude-runtime/host/scenario.ts";
import { assistant, init, lines } from "./stream.fixtures.ts";
import {
  DEFAULT_DRAFT,
  initialState,
  needsCode,
  reduce,
  type Action,
  type State,
} from "./state.ts";

const ORIGIN = "http://127.0.0.1:5173";

function apply(state: State, ...actions: readonly Action[]): State {
  return actions.reduce(reduce, state);
}

const send: Action = { type: "send", origin: ORIGIN };

const loadedResult: LoadResult = {
  version: "9.9.9",
  bundle: "code",
  assets: { "/$bunfs/x.txt": "x" },
  fromCache: false,
};

/** A page whose chosen version has loaded, which is what a message needs before it can run. */
function loaded(): State {
  return apply(initialState(), { type: "code-start" }, { type: "code-done", result: loadedResult });
}

function progress(stdout: string, files: Readonly<Record<string, string>> = {}): Action {
  const message: FrameMessage = { type: "progress", out: { stdout, stderr: "" }, files };

  return { type: "frame", message };
}

function finish(
  stdout: string,
  exit: number | null,
  {
    errors = [],
    files = { "/work/b.txt": "b" },
  }: Readonly<{ errors?: readonly string[]; files?: Readonly<Record<string, string>> }> = {},
): Action {
  const message: FrameMessage = {
    type: "done",
    out: { stdout, stderr: "err" },
    exit,
    files: { ...files },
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
    const state = apply(loaded(), send);

    expect(state.turns).toEqual([
      { prompt: DEFAULT_DRAFT, stdout: "", stderr: "", stopped: false },
    ]);
    expect(state).toMatchObject({ draft: "", status: "running", run: { id: 1 } });
    expect(state.run?.scenario.args[1]).toBe(DEFAULT_DRAFT);
  });

  it("does not send an empty draft or a second message while one runs", () => {
    const empty = apply(loaded(), { type: "draft", value: "  " });
    expect(reduce(empty, send)).toBe(empty);
    const running = apply(loaded(), send);
    expect(reduce({ ...running, draft: "more" }, send)).toEqual({ ...running, draft: "more" });
  });

  it("keeps the draft and says why when the port is wrong", () => {
    const state = apply(loaded(), { type: "option", key: "gateway", value: "80" }, send);

    expect(state.status).toBe("the gateway port is a number from 1024 to 65535");
    expect(state).toMatchObject({ run: null, turns: [], draft: DEFAULT_DRAFT });
  });

  it("follows progress, takes the session from the first output and keeps the files", () => {
    const state = apply(loaded(), send, progress(lines(init), { "/work/a.txt": "changed" }));

    expect(state.sessionId).toBe("sess-1");
    expect(state.files).toEqual({ "/work/a.txt": "changed" });
    expect(state.turns[0]?.stdout).toBe(lines(init));
    expect(state.run).not.toBeNull();
  });

  it("finishes with the exit code and the first error, and ends the run", () => {
    const ok = apply(loaded(), send, finish(lines(init), 0));
    expect(ok).toMatchObject({ status: "exit 0", run: null, files: { "/work/b.txt": "b" } });
    expect(ok.turns[0]).toMatchObject({ stderr: "err", stopped: false });

    const failed = apply(loaded(), send, finish("", 1, { errors: ["import: " + "x".repeat(300)] }));
    expect(failed.status).toBe(`exit 1 (import: ${"x".repeat(152)})`);

    expect(apply(loaded(), send, finish("", null)).status).toBe("no exit: the time limit passed");
    expect(
      apply(loaded(), send, finish("", null, { errors: ["import: Error: boom"] })).status,
    ).toBe("no exit (import: Error: boom)");
  });

  it("resumes the conversation in the next run", () => {
    const state = apply(
      loaded(),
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
    const state = apply(loaded(), send, progress("", { "/work/c.txt": "c" }), {
      type: "stop",
    });

    expect(state).toMatchObject({ status: "stopped", run: null, files: { "/work/c.txt": "c" } });
    expect(state.turns[0]?.stopped).toBe(true);
  });

  it("drops the session a stopped first message began, so the next message does not resume it", () => {
    const stopped = apply(loaded(), send, progress(lines(init)), { type: "stop" });
    const next = apply(stopped, { type: "draft", value: "again" }, send);

    expect(stopped.sessionId).toBeNull();
    expect(next.run?.scenario.args).not.toContain("--resume");
  });

  it("keeps the session of an earlier message when a later one is stopped", () => {
    const answered = apply(loaded(), send, progress(lines(init)), finish(lines(init), 0));
    const stopped = apply(answered, { type: "draft", value: "more" }, send, { type: "stop" });

    expect(stopped.sessionId).toBe("sess-1");
  });

  it("ignores a frame message once the run has ended", () => {
    const stopped = apply(loaded(), send, { type: "stop" });

    expect(reduce(stopped, progress(lines(assistant())))).toBe(stopped);
  });

  it("starts a new chat from the starting files and no session, but not while running", () => {
    const used = apply(loaded(), send, finish(lines(init), 0));
    expect(reduce(used, { type: "reset" })).toMatchObject({
      turns: [],
      files: STARTING_FILES,
      sessionId: null,
      status: "idle",
    });
    const running = apply(loaded(), send);
    expect(reduce(running, { type: "reset" })).toBe(running);
  });
});

describe("choosing a Claude Code version", () => {
  it("starts on the latest verified version, with the public registry and a Linux platform", () => {
    expect(initialState().code).toEqual({
      version: CLAUDE_VERSIONS.latestTested,
      registry: "https://registry.npmjs.org",
      platform: "linux-x64",
    });
  });

  it("needs the loader until the chosen version has loaded", () => {
    expect(needsCode(initialState())).toBe(true);
    expect(needsCode(loaded())).toBe(false);
  });

  it("does not send a message before a version has loaded", () => {
    const state = initialState();

    expect(reduce(state, send)).toBe(state);
  });

  it("shows the loader's stage in the status and holds the next message while it works", () => {
    const loading = apply(initialState(), { type: "code-start" });

    expect(loading).toMatchObject({ status: "loading: packument", run: null });
    expect(needsCode(loading)).toBe(false);
    expect(reduce(loading, send)).toBe(loading);
    expect(reduce(loading, { type: "reset" })).toBe(loading);

    const downloading = reduce(loading, {
      type: "code-progress",
      progress: { kind: "download", read: 5_000_000, total: 10_000_000 },
    });
    expect(downloading.status).toBe("loading: download 5.0 of 10.0 MB");
  });

  it("runs the next message on the bundle it loaded", () => {
    const state = reduce(loaded(), send);

    expect(state.source).toEqual({ version: "9.9.9", fromCache: false });
    expect(state.run?.bundle).toEqual({ bundle: "code", assets: { "/$bunfs/x.txt": "x" } });
    expect(state.status).toBe("running");
    expect(needsCode(state)).toBe(false);
  });

  it("clears what loaded when a setting changes, so the next message loads again", () => {
    const changed = reduce(loaded(), {
      type: "code-setting",
      patch: { version: "2.1.8", registry: "http://x" },
    });

    expect(changed).toMatchObject({ source: null, chosen: null, failed: null });
    expect(changed.code).toMatchObject({ version: "2.1.8", registry: "http://x" });
    expect(needsCode(changed)).toBe(true);
  });

  it("stops the loader: the status says stopped and a late result is ignored", () => {
    const stopped = apply(initialState(), { type: "code-start" }, { type: "stop" });

    expect(stopped).toMatchObject({ status: "stopped", loading: null });
    expect(reduce(stopped, { type: "code-done", result: loadedResult })).toBe(stopped);
    expect(
      reduce(stopped, {
        type: "code-progress",
        progress: { kind: "download", read: 1, total: undefined },
      }),
    ).toBe(stopped);
    expect(
      reduce(stopped, { type: "code-failed", failed: { stage: "download", message: "late" } }),
    ).toBe(stopped);
  });

  it("says which stage failed, keeps nothing to run, and loads again on the next message or another version", () => {
    const failed = apply(
      initialState(),
      { type: "code-start" },
      { type: "code-failed", failed: { stage: "download", message: "reset by peer" } },
    );

    expect(failed).toMatchObject({
      loading: null,
      source: null,
      chosen: null,
      failed: { stage: "download", message: "reset by peer" },
      status: "could not load Claude Code: download: reset by peer",
    });
    expect(needsCode(failed)).toBe(true);
    expect(reduce(failed, send)).toBe(failed);
    expect(reduce(failed, { type: "code-setting", patch: { version: "2.1.8" } }).failed).toBeNull();
  });
});

describe("an interactive run", () => {
  const records = {
    "/home/user/.claude/projects/-work/s9.jsonl": JSON.stringify({
      type: "user",
      uuid: "u1",
      sessionId: "s9",
      timestamp: "2026-01-01T00:00:00Z",
      message: { role: "user", content: "typed at the terminal" },
    }),
  };
  const started = (): State =>
    apply(
      loaded(),
      { type: "interactive", value: true },
      { type: "draft", value: "" },
      { type: "send", origin: "http://127.0.0.1:1" },
    );

  it("resumes the conversation of the printed messages before it", () => {
    const printed = apply(
      loaded(),
      { type: "draft", value: "first" },
      { type: "send", origin: "http://127.0.0.1:1" },
      finish(JSON.stringify({ type: "system", session_id: "sess-1" }), 0),
      { type: "interactive", value: true },
      { type: "draft", value: "" },
      { type: "send", origin: "http://127.0.0.1:1" },
    );

    expect(printed.run?.scenario.tty).toBeDefined();
    expect(printed.run?.scenario.args.slice(-2)).toEqual(["--resume", "sess-1"]);
  });

  it("adds the turns it records to the transcript, for the next message to continue", () => {
    const state = apply(started(), finish("", 0, { files: records }));

    expect(state.turns.map(({ prompt }) => prompt)).toEqual(["typed at the terminal"]);
    expect(state.sessionId).toBe("s9");
    expect(state.recording).toBeNull();
  });

  it("reads the records of a stored session when they arrive after the run has ended", () => {
    // A run on a stored session ends without reporting files: they are read from the session afterwards.
    const done: FrameMessage = {
      type: "done",
      out: { stdout: "", stderr: "" },
      exit: 0,
      errors: [],
    };
    const over = apply(started(), { type: "frame", message: done });

    expect(over.turns).toEqual([]);
    const read = apply(over, { type: "files", files: records });
    expect(read.turns.map(({ prompt }) => prompt)).toEqual(["typed at the terminal"]);
    expect(read.recording).toBeNull();
  });

  it("keeps the turns recorded before it was stopped", () => {
    const state = apply(started(), progress("", records), { type: "stop" });

    expect(state.turns).toHaveLength(1);
    expect(state.status).toBe("stopped");
  });

  it("leaves the conversation as it was when it records no message", () => {
    const state = apply(started(), finish("", 0, { files: {} }));

    expect(state.turns).toEqual([]);
    expect(state.sessionId).toBeNull();
  });

  it("runs on the machine in memory, and on the session's files, until a sandbox agent is chosen", () => {
    const state = apply(loaded(), { type: "send", origin: ORIGIN, session: "s1" });

    expect(state.run?.scenario.machine).toBeUndefined();
    expect(state.run?.scenario.session).toBe("s1");
  });

  it("sends a run to the sandbox agent through the page's relay, not on the session's files", () => {
    const state = apply(
      loaded(),
      { type: "machine", patch: { kind: "remote", port: "41234", token: "agent-token" } },
      { type: "send", origin: ORIGIN, session: "s1" },
    );

    expect(state.run?.scenario.machine).toEqual({
      kind: "remote",
      url: "ws://127.0.0.1:5173/agent/41234",
      token: "agent-token",
    });
    expect(state.run?.scenario.session).toBeUndefined();
  });

  it("does not send with a sandbox agent that has no port or token, and says why", () => {
    const noPort = apply(
      loaded(),
      { type: "machine", patch: { kind: "remote", token: "agent-token" } },
      send,
    );
    const noToken = apply(
      loaded(),
      { type: "machine", patch: { kind: "remote", port: "41234" } },
      send,
    );

    expect(noPort).toMatchObject({
      run: null,
      status: "the sandbox agent port is a number from 1024 to 65535",
    });
    expect(noToken).toMatchObject({
      run: null,
      status: "enter the sandbox agent's token, or choose the in-memory machine",
    });
  });
});

describe("exact mode", () => {
  const exact = (flags: string, draft: string): State =>
    apply(
      loaded(),
      { type: "exact", value: true },
      { type: "option", key: "flags", value: flags },
      { type: "draft", value: draft },
      send,
    );

  it("sends the prompt and the typed flags as the whole argument list, the page's own flags included", () => {
    const state = exact("-p --output-format json --verbose", "hi");

    expect(state.run?.scenario.args).toEqual(["hi", "-p", "--output-format", "json", "--verbose"]);
    expect(state.run?.scenario.env["DISABLE_TELEMETRY"]).toBeUndefined();
  });

  it("sends a run with no prompt, whose typed flags are the whole command", () => {
    expect(exact("--version", "").run?.scenario.args).toEqual(["--version"]);
  });

  it("is left as it was while a run is in flight", () => {
    const running = exact("-p", "hi");

    expect(reduce(running, { type: "exact", value: false }).exact).toBe(true);
  });

  it("refuses the page's own flags again once it is off", () => {
    const state = apply(
      loaded(),
      { type: "option", key: "flags", value: "--verbose" },
      { type: "draft", value: "hi" },
      send,
    );

    expect(state.run).toBeNull();
    expect(state.status).toBe("--verbose is set by the page, so it cannot be an extra flag");
  });
});

describe("a run the page hosts as an SDK host", () => {
  const permission = `${JSON.stringify({
    type: "control_request",
    request_id: "p1",
    request: { subtype: "can_use_tool", tool_name: "Write", input: { file_path: "/work/x" } },
  })}\n`;

  /** A loaded page with the SDK host toggle on and a message sent. */
  function hosted(): State {
    return apply(
      loaded(),
      { type: "sdk-host", value: true },
      { type: "draft", value: "first" },
      send,
    );
  }

  it("keeps the run's input open and writes the prompt there, not into the arguments", () => {
    const { run } = hosted();

    expect(run?.scenario.stdin).toBe("open");
    expect(run?.scenario.args).not.toContain("first");
    expect(run?.host?.outbox.at(-1)).toContain('"content":"first"');
  });

  it("sends a later message to the same process as a turn of its own, with the output that answered it", () => {
    const answered = apply(hosted(), progress("one\n"), { type: "draft", value: "second" }, send);

    expect(answered.run?.id).toBe(1);
    expect(answered.turns.map((turn) => turn.prompt)).toEqual(["first", "second"]);
    expect(answered.run?.host?.outbox.at(-1)).toContain('"content":"second"');
    const later = apply(answered, progress("one\ntwo\n"));
    expect(later.turns.map((turn) => turn.stdout)).toEqual(["one\n", "two\n"]);
  });

  it("holds a permission request until the person answers it, then writes the answer", () => {
    const asked = apply(hosted(), { type: "host-written", count: 2 }, progress(permission));

    expect(asked.run?.host?.pending.map((request) => request.requestId)).toEqual(["p1"]);
    const allowed = apply(asked, { type: "permission", requestId: "p1", answer: "allow" });
    expect(allowed.run?.host?.pending).toEqual([]);
    expect(allowed.run?.host?.outbox).toHaveLength(1);
  });

  it("takes no further message once the input has ended", () => {
    const ended = apply(hosted(), { type: "end-input" }, { type: "draft", value: "late" }, send);

    expect(ended.run?.host?.ended).toBe(true);
    expect(ended.turns.map((turn) => turn.prompt)).toEqual(["first"]);
  });

  it("hosts no run while the toggle is off, nor one with a terminal", () => {
    expect(apply(loaded(), { type: "draft", value: "x" }, send).run?.host).toBeNull();
    const terminal = apply(
      loaded(),
      { type: "sdk-host", value: true },
      { type: "interactive", value: true },
      send,
    );
    expect(terminal.run?.host).toBeNull();
    expect(terminal.run?.scenario.stdin).toBeUndefined();
  });
});

describe("sessions running at once in one page", () => {
  /** A page with a run in flight on its first session. */
  function running(): State {
    return apply(loaded(), send);
  }

  it("parks a running session when a new one starts, and the new one can run beside it", () => {
    const first = running();
    const second = apply(
      first,
      { type: "new-session", name: "two" },
      { type: "draft", value: "second" },
      send,
    );

    expect(second.background).toHaveLength(1);
    expect(second.name).toBe("two");
    expect(second.background[0]?.name).toBe("default");
    expect(second.background[0]?.run?.id).toBe(first.run?.id);
    expect(second.run?.id).not.toBe(first.run?.id);
    expect(second.turns.map((turn) => turn.prompt)).toEqual(["second"]);
    expect(second.background[0]?.turns.map((turn) => turn.prompt)).toEqual([DEFAULT_DRAFT]);
  });

  it("gives a frame that names a parked run to that session, and ends only that run", () => {
    const first = running();
    const parked = first.run?.id ?? 0;
    const second = apply(
      first,
      { type: "new-session", name: "two" },
      { type: "draft", value: "second" },
      send,
    );
    const message: FrameMessage = {
      type: "done",
      out: { stdout: lines(init, assistant("one")), stderr: "" },
      exit: 0,
      files: { "/work/a.txt": "a" },
      errors: [],
    };
    const after = reduce(second, { type: "frame", message, run: parked });

    expect(after.background[0]?.run).toBeNull();
    expect(after.background[0]?.status).toBe("exit 0");
    expect(after.background[0]?.sessionId).toBe("sess-1");
    expect(after.run).not.toBeNull();
    expect(after.turns[0]?.stdout).toBe("");
  });

  it("switches to a parked session and parks the one shown, running or not", () => {
    const second = apply(
      running(),
      { type: "new-session", name: "two" },
      { type: "draft", value: "second" },
      send,
    );
    const back = reduce(second, { type: "switch", index: 0 });

    expect(back.turns.map((turn) => turn.prompt)).toEqual([DEFAULT_DRAFT]);
    expect(back.run?.id).toBe(second.background[0]?.run?.id);
    expect(back.background[0]?.turns.map((turn) => turn.prompt)).toEqual(["second"]);
    expect(back.background[0]?.run?.id).toBe(second.run?.id);
  });

  it("stops the session shown without ending a parked one", () => {
    const second = apply(
      running(),
      { type: "new-session", name: "two" },
      { type: "draft", value: "second" },
      send,
      { type: "stop" },
    );

    expect(second.run).toBeNull();
    expect(second.background[0]?.run).not.toBeNull();
  });
});

describe("static hosting without a local relay", () => {
  it("defaults to apiKey with an empty model and omits relay and loopback from built scenarios", () => {
    const state = apply(
      initialState({ hasRelay: false }),
      { type: "code-start" },
      { type: "code-done", result: loadedResult },
      { type: "credential", patch: { value: "sk-ant-test" } },
      { type: "send", origin: "https://mearman.github.io" },
    );

    expect(state.credential.kind).toBe("apiKey");
    expect(state.options.model).toBe("");
    expect(state.run?.scenario.relay).toBeUndefined();
    expect(state.run?.scenario.loopback).toBeUndefined();
    expect(state.run?.scenario.env["ANTHROPIC_API_KEY"]).toBe("sk-ant-test");
    expect(state.run?.scenario.env["ANTHROPIC_MODEL"]).toBeUndefined();
  });

  it("enables gateway, relay, loopback, and remote agent routing when a custom relay URL is configured", () => {
    const booted = apply(
      initialState({ hasRelay: false, relayUrl: "http://127.0.0.1:4173/" }),
      { type: "code-start" },
      { type: "code-done", result: loadedResult },
    );

    expect(booted.credential.kind).toBe("gateway");
    expect(booted.options.model).toBe(defaultOptions.model);
    expect(booted.options.relayUrl).toBe("http://127.0.0.1:4173/");

    const sent = apply(
      booted,
      { type: "machine", patch: { kind: "remote", port: "41234", token: "agent-token" } },
      { type: "send", origin: "https://mearman.github.io" },
    );

    expect(sent.run?.scenario.relay).toBe("http://127.0.0.1:4173/relay");
    expect(sent.run?.scenario.loopback).toBe("ws://127.0.0.1:4173/loopback");
    expect(sent.run?.scenario.env["ANTHROPIC_BASE_URL"]).toBe("http://127.0.0.1:4173/gw/18081");
    expect(sent.run?.scenario.machine).toEqual({
      kind: "remote",
      url: "ws://127.0.0.1:4173/agent/41234",
      token: "agent-token",
    });
  });

  it("rejects sending when a custom relay URL is malformed", () => {
    const state = apply(
      loaded(),
      { type: "option", key: "relayUrl", value: "not-a-url" },
      { type: "send", origin: ORIGIN },
    );

    expect(state.run).toBeNull();
    expect(state.status).toBe("the relay address must be a valid http or https URL");
  });

  it("defaults to apiKey with /relay and omits loopback on hosted Anthropic-only relays", () => {
    const state = apply(
      initialState({ hasRelay: true, hasGateway: false }),
      { type: "code-start" },
      { type: "code-done", result: loadedResult },
      { type: "credential", patch: { kind: "oauthToken", value: "sk-ant-oat01-hosted" } },
      { type: "send", origin: "https://isomorphic-claude.pages.dev" },
    );

    expect(state.options.model).toBe("");
    expect(state.run?.scenario.relay).toBe("https://isomorphic-claude.pages.dev/relay");
    expect(state.run?.scenario.loopback).toBeUndefined();
    expect(state.run?.scenario.env["CLAUDE_CODE_OAUTH_TOKEN"]).toBe("sk-ant-oat01-hosted");
  });
});

describe("credential and model switching hygiene", () => {
  it.each(["apiKey", "oauthToken", "authToken", "signIn"] as const)(
    "clears the default gateway model when switching to %s and restores it on return to gateway",
    (kind) => {
      const switched = reduce(initialState(), { type: "credential", patch: { kind } });
      expect(switched.options.model).toBe("");

      const back = reduce(switched, { type: "credential", patch: { kind: "gateway" } });
      expect(back.options.model).toBe(defaultOptions.model);
    },
  );

  it("preserves a user-chosen model across credential switches and reset", () => {
    const customised = apply(
      initialState(),
      { type: "option", key: "model", value: "claude-sonnet-4-6" },
      { type: "credential", patch: { kind: "apiKey" } },
    );
    expect(customised.options.model).toBe("claude-sonnet-4-6");

    const back = reduce(customised, { type: "credential", patch: { kind: "gateway" } });
    expect(back.options.model).toBe("claude-sonnet-4-6");

    const staticReset = reduce(initialState({ hasRelay: false }), { type: "reset" });
    expect(staticReset.options.model).toBe("");

    const gatewayReset = reduce(initialState(), { type: "reset" });
    expect(gatewayReset.options.model).toBe(defaultOptions.model);
  });

  it("leaves options.model untouched when only credential value changes or kind is unchanged", () => {
    const clearedGateway = apply(
      initialState(),
      { type: "option", key: "model", value: "" },
      { type: "credential", patch: { kind: "gateway", value: "ignored" } },
    );
    expect(clearedGateway.options.model).toBe("");

    const editedValue = reduce(initialState(), {
      type: "credential",
      patch: { value: "edited" },
    });
    expect(editedValue.options.model).toBe(defaultOptions.model);
  });

  it("clears source and chosen bundle on code-cache-cleared only when not loading", () => {
    const withLoadedCode = reduce(reduce(initialState(), { type: "code-start" }), {
      type: "code-done",
      result: {
        version: "2.1.337",
        bundle: "export {};",
        assets: {},
        fromCache: false,
      },
    });
    expect(withLoadedCode.source).toEqual({ version: "2.1.337", fromCache: false });
    expect(withLoadedCode.chosen).not.toBeNull();

    const cleared = reduce(withLoadedCode, { type: "code-cache-cleared" });
    expect(cleared.source).toBeNull();
    expect(cleared.chosen).toBeNull();

    const loading = reduce(initialState(), { type: "code-start" });
    expect(reduce(loading, { type: "code-cache-cleared" })).toBe(loading);
  });
});
