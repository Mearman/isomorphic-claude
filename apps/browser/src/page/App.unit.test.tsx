// @vitest-environment jsdom
import { act, cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LoadProgress, LoadResult } from "claude-runtime/latest/orchestrator.ts";
import { StageError } from "claude-runtime/latest/errors.ts";
import { CLAUDE_VERSIONS } from "claude-runtime/latest/versions.ts";
import { App, type AppProps } from "./App.tsx";
import type { AppVersionInfo } from "./app-version.ts";
import type { PageSession } from "./persistence.ts";
import type { CodeLoader, CodeRequest, ReleaseLister } from "./latest/loader.ts";
import { assistant, done, init, lines } from "./stream.fixtures.ts";
import { renderWithMantine } from "./testing/render.tsx";

afterEach(cleanup);

const loadedResult: LoadResult = {
  version: "9.9.9",
  bundle: "export {};",
  assets: { "/$bunfs/a.txt": "a" },
  fromCache: false,
};

/** A loader that has the chosen version at once. */
const instantLoader: CodeLoader = async () => Promise.resolve(loadedResult);

/** A registry that lists nothing. */
const noReleases: ReleaseLister = async () => Promise.resolve([]);

/** Renders the page with a loader that loads at once and a registry that lists nothing, unless the test says otherwise. */
function renderApp(props: Partial<AppProps> = {}): void {
  renderWithMantine(<App loadCode={instantLoader} listReleases={noReleases} {...props} />);
}

/** Waits for timers and the promises behind them to run. */
async function pause(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Presses Send and lets the load that precedes the run, and the run's own start, finish. */
async function clickSend(): Promise<void> {
  await userEvent.click(screen.getByRole("button", { name: "Send" }));
  await act(async () => {
    await pause(0);
  });
}

beforeEach(() => {
  URL.createObjectURL = () => "blob:test/code";
  URL.revokeObjectURL = () => undefined;
});

/** Delivers a message as the runner frame would post it. */
function fromFrame(frame: HTMLIFrameElement, data: unknown): void {
  act(() => {
    window.dispatchEvent(new MessageEvent("message", { data, source: frame.contentWindow }));
  });
}

function status(): string | null | undefined {
  return document.getElementById("status")?.textContent;
}

describe("App", () => {
  it("starts idle with the prompt filled in and the files listed", () => {
    renderApp();

    expect(status()).toBe("idle");
    expect(document.getElementById("files")?.textContent).toContain("/work/a.txt");
    expect(document.querySelector("iframe")).toBeNull();
  });

  it("runs a message: hands the scenario to a frame, follows its messages and ends with the exit code", async () => {
    renderApp();
    await clickSend();
    const frame = document.querySelector("iframe");
    if (frame === null) throw new Error("no frame");

    expect(status()).toBe("running");
    expect(window.__SCENARIO?.args[1]).toBe("Read /work/a.txt and tell me its second line.");
    expect(document.getElementById("stop")).not.toBeNull();

    fromFrame(frame, {
      type: "progress",
      out: { stdout: lines(init, assistant({ type: "text", text: "second line" })), stderr: "" },
      files: { "/work/a.txt": "x" },
    });
    expect(document.getElementById("output")?.textContent).toContain("second line");

    fromFrame(frame, {
      type: "done",
      out: { stdout: lines(init, done), stderr: "" },
      exit: 0,
      files: { "/work/a.txt": "x" },
      errors: [],
    });
    expect(status()).toBe("exit 0");
    expect(document.querySelector("iframe")).toBeNull();
    expect(document.getElementById("stop")).toBeNull();
  });

  it("runs with the Exact arguments toggle pressed on only the prompt and the typed flags", async () => {
    renderApp();
    await userEvent.type(screen.getByLabelText("extra flags"), "-p --verbose");
    await userEvent.click(screen.getByRole("button", { name: "Exact arguments" }));
    await clickSend();

    expect(window.__SCENARIO?.args).toEqual([
      "Read /work/a.txt and tell me its second line.",
      "-p",
      "--verbose",
    ]);
  });

  it("ignores messages that are not from the frame or do not match the protocol", async () => {
    renderApp();
    await clickSend();
    const frame = document.querySelector("iframe");
    if (frame === null) throw new Error("no frame");
    act(() => {
      window.dispatchEvent(new MessageEvent("message", { data: { type: "done", exit: 0 } }));
    });
    fromFrame(frame, { type: "nonsense" });

    expect(status()).toBe("running");
  });

  it("stops on Escape and removes the frame", async () => {
    renderApp();
    await clickSend();
    await userEvent.keyboard("{Escape}");

    expect(status()).toBe("stopped");
    expect(document.querySelector("iframe")).toBeNull();
    expect(screen.getByText("stopped", { selector: "div" })).toBeTruthy();
  });

  it("does not run with a gateway port out of range", async () => {
    renderApp();
    const gateway = document.getElementById("gateway");
    if (gateway === null) throw new Error("no #gateway");
    await userEvent.clear(gateway);
    await userEvent.type(gateway, "80");
    await clickSend();

    expect(status()).toBe("the gateway port is a number from 1024 to 65535");
    expect(document.querySelector("iframe")).toBeNull();
  });
});

/** A loader the test settles by hand, which records what it was asked and lets the test report progress. */
function controlledLoader(): {
  loader: CodeLoader;
  calls: CodeRequest[];
  progress: (progress: LoadProgress) => void;
  settle: (result: LoadResult) => Promise<void>;
  fail: (error: Error) => Promise<void>;
} {
  const calls: CodeRequest[] = [];
  let report: (progress: LoadProgress) => void = () => undefined;
  let resolve: (result: LoadResult) => void = () => undefined;
  let reject: (error: Error) => void = () => undefined;
  const loader: CodeLoader = async (request, onProgress) => {
    calls.push(request);
    report = onProgress;

    return new Promise<LoadResult>((finish, fail) => {
      resolve = finish;
      reject = fail;
    });
  };

  return {
    loader,
    calls,
    progress: (progress) => {
      act(() => {
        report(progress);
      });
    },
    settle: async (result) => {
      await act(async () => {
        resolve(result);
        await Promise.resolve();
      });
    },
    fail: async (error) => {
      await act(async () => {
        reject(error);
        await Promise.resolve();
      });
    },
  };
}

function source(): string | null | undefined {
  return document.getElementById("source")?.textContent;
}

describe("App choosing a Claude Code version", () => {
  it("has the version control with the latest verified version chosen and no source line before a load", () => {
    renderApp();

    expect(document.getElementById("version")?.textContent).toContain(CLAUDE_VERSIONS.latestTested);
    expect(document.getElementById("registry")).not.toBeNull();
    expect(source()).toBeUndefined();
  });

  it("opens on the version, registry and platform the address names", async () => {
    const { loader, calls } = controlledLoader();
    renderApp({
      loadCode: loader,
      initialCode: { version: "2.1.8", registry: "http://127.0.0.1:4873", platform: "linux-arm64" },
    });
    expect(document.getElementById("version")?.textContent).toContain("2.1.8");
    await clickSend();

    expect(calls).toEqual([
      { version: "2.1.8", registry: "http://127.0.0.1:4873", platform: "linux-arm64" },
    ]);
  });

  it("lists the registry's releases in the version control", async () => {
    const lister: ReleaseLister = vi
      .fn<ReleaseLister>()
      .mockResolvedValue([{ version: "2.1.8", tags: [] }]);
    renderApp({ listReleases: lister });
    await act(async () => {
      await pause(700);
    });
    await userEvent.click(screen.getByRole("button", { name: /version/ }));

    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "latest",
      "2.1.8",
      CLAUDE_VERSIONS.latestTested,
    ]);
    expect(lister).toHaveBeenCalledWith({
      registry: "https://registry.npmjs.org",
      platform: "linux-x64",
    });
  });

  it("says why the releases could not be listed", async () => {
    renderApp({ listReleases: async () => Promise.reject(new Error("registry unreachable")) });
    await act(async () => {
      await pause(700);
    });

    expect(document.getElementById("releases-error")?.textContent).toContain(
      "registry unreachable",
    );
  });

  it("loads before the first run, shows each stage, then runs the frame on the loaded bundle", async () => {
    const { loader, calls, progress, settle } = controlledLoader();
    renderApp({ loadCode: loader });
    await clickSend();

    expect(calls).toEqual([
      {
        version: CLAUDE_VERSIONS.latestTested,
        registry: "https://registry.npmjs.org",
        platform: "linux-x64",
      },
    ]);
    expect(status()).toBe("loading: packument");
    expect(document.getElementById("load-progress")?.textContent).toContain(
      "Preparing Claude Code",
    );
    expect(document.querySelector("iframe")).toBeNull();
    expect(document.getElementById("stop")).not.toBeNull();

    progress({ kind: "download", read: 1_500_000, total: 3_000_000 });
    expect(status()).toBe("loading: download 1.5 of 3.0 MB");
    expect(document.getElementById("load-progress")?.textContent).toContain(
      "loading: download 1.5 of 3.0 MB",
    );
    progress({ kind: "stage", stage: "smoke", phase: "start" });
    expect(status()).toBe("loading: smoke");

    await settle(loadedResult);
    expect(document.getElementById("load-progress")).toBeNull();

    expect(source()).toBe("running Claude Code 9.9.9");
    expect(status()).toBe("running");
    expect(document.querySelector("iframe")).not.toBeNull();
    expect(window.__SCENARIO).toMatchObject({
      bundleUrl: "blob:test/code",
      assets: { "/$bunfs/a.txt": "a" },
    });
  });

  it("shows loading sub-stage details and elapsed seconds per stage", async () => {
    vi.useFakeTimers();
    try {
      const { loader, progress, settle } = controlledLoader();
      renderApp({ loadCode: loader });
      act(() => {
        screen.getByRole("button", { name: "Send" }).click();
      });

      expect(status()).toBe("loading: packument");

      progress({ kind: "stage", stage: "bundle", phase: "start" });
      progress({ kind: "detail", stage: "bundle", detail: "compiling esbuild-wasm" });
      expect(status()).toBe("loading: bundle (compiling esbuild-wasm)");

      act(() => {
        vi.advanceTimersByTime(3000);
      });
      expect(status()).toBe("loading: bundle (compiling esbuild-wasm, 3s)");

      progress({ kind: "stage", stage: "smoke", phase: "start" });
      expect(status()).toBe("loading: smoke");

      act(() => {
        vi.advanceTimersByTime(2000);
      });
      expect(status()).toBe("loading: smoke (2s)");

      await settle(loadedResult);
    } finally {
      vi.useRealTimers();
    }
  });

  it("loads the version, registry and platform that were picked and typed", async () => {
    const { loader, calls } = controlledLoader();
    renderApp({
      loadCode: loader,
      listReleases: async () => Promise.resolve([{ version: "2.1.8", tags: [] }]),
    });
    await act(async () => {
      await pause(700);
    });
    await userEvent.click(screen.getByRole("button", { name: /version/ }));
    await userEvent.click(screen.getByRole("option", { name: "2.1.8" }));
    const registry = document.getElementById("registry");
    if (registry === null) throw new Error("no #registry");
    await userEvent.clear(registry);
    await userEvent.type(registry, "http://127.0.0.1:4873");
    await userEvent.click(screen.getByRole("button", { name: /platform/ }));
    await userEvent.click(screen.getByRole("option", { name: "darwin-arm64" }));
    await clickSend();

    expect(calls).toEqual([
      { version: "2.1.8", registry: "http://127.0.0.1:4873", platform: "darwin-arm64" },
    ]);
  });

  it("says which stage failed, runs nothing, and loads again on the next message", async () => {
    const { loader, calls, fail, settle } = controlledLoader();
    renderApp({ loadCode: loader });
    await clickSend();
    await fail(new StageError("download", "https://x/y.tgz answered 500"));

    expect(status()).toBe("could not load Claude Code: download: https://x/y.tgz answered 500");
    expect(document.getElementById("load-error")?.textContent).toContain(
      "https://x/y.tgz answered 500",
    );
    expect(source()).toBeUndefined();
    expect(document.querySelector("iframe")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(calls).toHaveLength(2);
    await settle(loadedResult);
    expect(document.getElementById("load-error")).toBeNull();
    expect(status()).toBe("running");
  });

  it("labels the active session as preparing while loading Claude Code", async () => {
    const { loader, settle } = controlledLoader();
    renderApp({
      loadCode: loader,
      openSession: async (name) =>
        Promise.resolve({
          id: name,
          load: async () => Promise.resolve({ files: {}, turns: [], sessionId: null }),
          adopt: () => undefined,
          seed: async () => Promise.resolve(),
          replaceFiles: async () => Promise.resolve(),
          save: async () => Promise.resolve(),
          watch: () => () => undefined,
        } as unknown as PageSession),
    });

    await clickSend();
    expect(document.getElementById("sessions")?.textContent).toContain("preparing");

    await settle(loadedResult);
    expect(document.getElementById("sessions")?.textContent).toContain("running");
  });

  it("loads once: a second message runs on the bundle already loaded", async () => {
    const { loader, calls, settle } = controlledLoader();
    renderApp({ loadCode: loader });
    await clickSend();
    await settle(loadedResult);
    const frame = document.querySelector("iframe");
    if (frame === null) throw new Error("no frame");
    fromFrame(frame, {
      type: "done",
      out: { stdout: lines(init, done), stderr: "" },
      exit: 0,
      files: {},
      errors: [],
    });
    await userEvent.type(document.getElementById("prompt") ?? document.body, "again");
    await clickSend();

    expect(calls).toHaveLength(1);
    expect(status()).toBe("running");
    expect(window.__SCENARIO?.bundleUrl).toBe("blob:test/code");
  });

  it("loads again after another version is picked", async () => {
    const { loader, calls, settle } = controlledLoader();
    renderApp({
      loadCode: loader,
      listReleases: async () => Promise.resolve([{ version: "2.1.8", tags: [] }]),
    });
    await clickSend();
    await settle(loadedResult);
    await userEvent.keyboard("{Escape}");
    await act(async () => {
      await pause(700);
    });
    await userEvent.click(screen.getByRole("button", { name: /version/ }));
    await userEvent.click(screen.getByRole("option", { name: "2.1.8" }));
    expect(source()).toBeUndefined();
    await clickSend();

    expect(calls.map((call) => call.version)).toEqual([CLAUDE_VERSIONS.latestTested, "2.1.8"]);
  });

  it("offers a manual switch to the verified version when loading another version fails", async () => {
    const loader: CodeLoader = vi
      .fn<CodeLoader>()
      .mockRejectedValueOnce(new StageError("smoke", "missing browser shims"))
      .mockResolvedValueOnce({ ...loadedResult, version: CLAUDE_VERSIONS.latestTested });
    renderApp({
      loadCode: loader,
      initialCode: {
        version: "latest",
        registry: "https://registry.npmjs.org",
        platform: "linux-x64",
      },
    });

    await clickSend();
    expect(document.getElementById("version")?.textContent).toContain("latest");
    const button = document.getElementById("use-verified-version");
    expect(button?.textContent).toContain(CLAUDE_VERSIONS.latestTested);
    if (button === null) throw new Error("missing #use-verified-version");

    await userEvent.click(button);
    expect(document.getElementById("version")?.textContent).toContain(CLAUDE_VERSIONS.latestTested);
    expect(document.getElementById("use-verified-version")).toBeNull();
  });

  it("does not load for a gateway port the next message would refuse", async () => {
    const { loader, calls } = controlledLoader();
    renderApp({ loadCode: loader });
    const gateway = document.getElementById("gateway");
    if (gateway === null) throw new Error("no #gateway");
    await userEvent.clear(gateway);
    await userEvent.type(gateway, "80");
    await clickSend();

    expect(calls).toEqual([]);
    expect(status()).toBe("the gateway port is a number from 1024 to 65535");
  });

  it("stops the loader on Escape: nothing runs, and what it finishes with is ignored", async () => {
    const { loader, settle } = controlledLoader();
    renderApp({ loadCode: loader });
    await clickSend();
    await userEvent.keyboard("{Escape}");
    await settle(loadedResult);

    expect(status()).toBe("stopped");
    expect(source()).toBeUndefined();
    expect(document.querySelector("iframe")).toBeNull();
  });

  describe("a message sent as a run ends", () => {
    it("starts its process on the files the run's last read returns, not the ones the page held before it", async () => {
      const TRANSCRIPT = "/home/user/.claude/projects/-work/session.jsonl";
      let release: () => void = () => undefined;
      const slow = new Promise<void>((resolve) => {
        release = resolve;
      });
      let slowNext = false;
      const session = {
        id: "s",
        // The read the page makes when a run ends is slow, and holds what the run wrote last.
        load: async () => {
          const mine = slowNext;
          slowNext = false;
          if (mine) await slow;

          return { files: mine ? { [TRANSCRIPT]: "turn" } : {}, turns: [], sessionId: null };
        },
        adopt: () => undefined,
        seed: async () => Promise.resolve(),
        replaceFiles: async () => Promise.resolve(),
        save: async () => Promise.resolve(),
        watch: () => () => undefined,
      } as unknown as PageSession;
      renderApp({ session });
      await act(async () => {
        await pause(0);
      });
      await clickSend();
      const frame = document.querySelector("iframe");
      if (frame === null) throw new Error("no frame");
      slowNext = true;
      fromFrame(frame, {
        type: "done",
        out: { stdout: lines(init, assistant({ type: "text", text: "hello" }), done), stderr: "" },
        exit: 0,
        errors: [],
      });
      // The next message is sent while that read is still pending.
      await userEvent.type(document.getElementById("prompt") ?? document.body, "again");
      await userEvent.click(screen.getByRole("button", { name: "Send" }));
      await act(async () => {
        await pause(0);
      });
      expect(status()).not.toBe("running");
      await act(async () => {
        release();
        await pause(20);
      });

      expect(status()).toBe("running");
      expect(Object.keys(window.__SCENARIO?.files ?? {})).toContain(TRANSCRIPT);
    });
  });

  describe("with a stored session", () => {
    /** A stored session whose writes finish when the test says: `load` returns what the last finished write holds. */
    function slowSession(): { session: PageSession; finish: () => void; pending: () => number } {
      const waiting: (() => void)[] = [];
      let stored: { turns: unknown; sessionId: string | null } = { turns: [], sessionId: null };
      const session = {
        id: "s",
        load: async () => Promise.resolve({ files: {}, ...stored }),
        adopt: () => undefined,
        seed: async () => Promise.resolve(),
        replaceFiles: async () => Promise.resolve(),
        save: async (saved: { turns: unknown; sessionId: string | null }) =>
          new Promise<void>((resolve) => {
            waiting.push(() => {
              stored = { turns: saved.turns, sessionId: saved.sessionId };
              resolve();
            });
          }),
        watch: () => () => undefined,
      } as unknown as PageSession;

      return {
        session,
        finish: () => {
          waiting.shift()?.();
        },
        pending: () => waiting.length,
      };
    }

    it("neither sends nor starts a new conversation before the store has been read, which would bring the old conversation back", async () => {
      const heldReads: (() => void)[] = [];
      const session = {
        id: "s",
        load: async () =>
          new Promise((resolve) => {
            heldReads.push(() => {
              resolve({ files: {}, turns: [], sessionId: null });
            });
          }),
        adopt: () => undefined,
        seed: async () => Promise.resolve(),
        replaceFiles: async () => Promise.resolve(),
        save: async () => Promise.resolve(),
        watch: () => () => undefined,
      } as unknown as PageSession;
      renderApp({ session });
      const controls = (): readonly boolean[] =>
        ["Send", "New chat"].map(
          (name) => screen.getByRole<HTMLButtonElement>("button", { name }).disabled,
        );

      expect(controls()).toEqual([true, true]);
      await act(async () => {
        heldReads.shift()?.();
        await pause(0);
      });
      expect(controls()).toEqual([false, false]);
    });

    it("a read of the store that began before a new conversation and ends after its save landed does not bring the old conversation back", async () => {
      let stored: { turns: unknown; sessionId: string | null } = { turns: [], sessionId: null };
      const heldReads: (() => void)[] = [];
      const session = {
        id: "s",
        // Each read sees the store as it is when it starts, and ends when the test lets it.
        load: async () => {
          const seen = { files: {}, ...stored };

          return new Promise<typeof seen>((resolve) => {
            heldReads.push(() => {
              resolve(seen);
            });
          });
        },
        adopt: () => undefined,
        seed: async () => Promise.resolve(),
        replaceFiles: async () => Promise.resolve(),
        save: async (saved: { turns: unknown; sessionId: string | null }) => {
          stored = { turns: saved.turns, sessionId: saved.sessionId };

          return Promise.resolve();
        },
        watch: () => () => undefined,
      } as unknown as PageSession;
      renderApp({ session });
      // The page's first read of the empty store.
      await act(async () => {
        heldReads.shift()?.();
        await pause(0);
      });
      await clickSend();
      const frame = document.querySelector("iframe");
      if (frame === null) throw new Error("no frame");
      fromFrame(frame, {
        type: "done",
        out: { stdout: lines(init, assistant({ type: "text", text: "hello" }), done), stderr: "" },
        exit: 0,
        errors: [],
      });
      // The run's save lands, and the read that follows it is held while the person starts a new conversation.
      await act(async () => {
        await pause(0);
      });
      await userEvent.click(screen.getByRole("button", { name: "New chat" }));
      await act(async () => {
        await pause(0);
      });
      // The reads end newest first, so the ones that began before the new conversation end last.
      await act(async () => {
        while (heldReads.length > 0) heldReads.pop()?.();
        await pause(0);
      });
      await act(async () => {
        await pause(0);
      });

      expect(document.getElementById("output")?.textContent.trim()).toBe("");
    });

    it("a read of the store that finishes while a later save is being written does not bring back the conversation the page just started again", async () => {
      const { session, finish, pending } = slowSession();
      renderApp({ session });
      await act(async () => {
        await pause(0);
      });
      await clickSend();
      const frame = document.querySelector("iframe");
      if (frame === null) throw new Error("no frame");
      fromFrame(frame, {
        type: "done",
        out: { stdout: lines(init, assistant({ type: "text", text: "hello" }), done), stderr: "" },
        exit: 0,
        errors: [],
      });
      await act(async () => {
        await pause(0);
      });
      // The run's save is being written; the page starts a new conversation, which is a second save.
      expect(pending()).toBe(1);
      await userEvent.click(screen.getByRole("button", { name: "New chat" }));
      await act(async () => {
        await pause(0);
      });
      expect(pending()).toBe(2);
      // The first save finishes and its read sees the old conversation while the second is still being written.
      await act(async () => {
        finish();
        await pause(0);
      });

      expect(document.getElementById("output")?.textContent.trim()).toBe("");

      await act(async () => {
        finish();
        await pause(0);
      });

      expect(document.getElementById("output")?.textContent.trim()).toBe("");
    });
  });

  describe("with a real credential", () => {
    const CANARY = "e2e-credential-canary";

    /** Picks the credential kind and types the secret, as a person would. */
    async function enter(kind: string): Promise<void> {
      await userEvent.click(document.getElementById("credential-kind") ?? document.body);
      await userEvent.click(await screen.findByRole("option", { name: kind }));
      await userEvent.type(document.getElementById("credential") ?? document.body, CANARY);
    }

    /** A stored session that records everything the page writes to it. */
    function recordingSession(): { session: PageSession; written: string[] } {
      const written: string[] = [];
      const snapshot = { files: {}, turns: [], sessionId: null };
      const session: PageSession = {
        id: "s",
        load: async () => Promise.resolve(snapshot),
        adopt: () => undefined,
        seed: async (files) => {
          written.push(JSON.stringify(files));

          return Promise.resolve();
        },
        replaceFiles: async (files) => {
          written.push(JSON.stringify(files));

          return Promise.resolve();
        },
        save: async (saved) => {
          written.push(JSON.stringify(saved));

          return Promise.resolve();
        },
        watch: () => () => undefined,
      };

      return { session, written };
    }

    it("an api key from the page reaches the run as ANTHROPIC_API_KEY, with the Anthropic API relayed through the page's server", async () => {
      renderApp();
      await enter("apiKey");
      await clickSend();

      expect(window.__SCENARIO?.env["ANTHROPIC_API_KEY"]).toBe(CANARY);
      expect(window.__SCENARIO?.env["ANTHROPIC_BASE_URL"]).toBeUndefined();
      expect(window.__SCENARIO?.relay).toBe(`${window.location.origin}/relay`);
    });

    it("an oauth token from the page reaches the run as CLAUDE_CODE_OAUTH_TOKEN", async () => {
      renderApp();
      await enter("oauthToken");
      await clickSend();

      expect(window.__SCENARIO?.env["CLAUDE_CODE_OAUTH_TOKEN"]).toBe(CANARY);
      expect(window.__SCENARIO?.env["ANTHROPIC_API_KEY"]).toBeUndefined();
    });

    it("the credential is not saved with the session", async () => {
      const { session, written } = recordingSession();
      renderApp({ session });
      await enter("apiKey");
      await clickSend();
      const frame = document.querySelector("iframe");
      if (frame === null) throw new Error("no frame");
      fromFrame(frame, {
        type: "done",
        out: { stdout: lines(init, done), stderr: "" },
        exit: 0,
        errors: [],
      });
      await act(async () => Promise.resolve());

      expect(written.length).toBeGreaterThan(0);
      expect(written.join("\n")).not.toContain(CANARY);
    });

    it("the scenario is not kept on the window once the run ends", async () => {
      renderApp();
      await enter("apiKey");
      await clickSend();
      await userEvent.keyboard("{Escape}");

      expect(window.__SCENARIO).toBeUndefined();
    });

    it("the credential is cleared when the page is reloaded", async () => {
      renderApp();
      await enter("apiKey");
      expect(document.getElementById("credential")).toHaveProperty("value", CANARY);
      cleanup();
      renderApp();

      expect(document.getElementById("credential")).toBeNull();
      expect(document.getElementById("credential-kind")?.textContent).toContain("gateway");
    });

    it("does not run with a key or token field left empty", async () => {
      renderApp();
      await userEvent.click(document.getElementById("credential-kind") ?? document.body);
      await userEvent.click(await screen.findByRole("option", { name: "apiKey" }));
      await clickSend();

      expect(status()).toBe("enter the key or token, or choose the gateway");
      expect(document.querySelector("iframe")).toBeNull();
    });

    it("starts in direct browser mode when hosted statically without a local relay", async () => {
      renderApp({ hasRelay: false });
      expect(document.getElementById("credential-kind")?.textContent).toContain("apiKey");
      expect(document.getElementById("credential")).not.toBeNull();

      await userEvent.type(document.getElementById("credential") ?? document.body, CANARY);
      await clickSend();

      expect(window.__SCENARIO?.env["ANTHROPIC_API_KEY"]).toBe(CANARY);
      expect(window.__SCENARIO?.relay).toBeUndefined();
      expect(window.__SCENARIO?.loopback).toBeUndefined();
    });

    it("tests a typed credential without calling loadCode and clears the result on edits", async () => {
      const loader = vi.fn<CodeLoader>(instantLoader);
      const originalFetch = globalThis.fetch;
      const fetchMock = vi.fn(async () =>
        Promise.resolve(
          new Response(JSON.stringify({ data: [{ id: "claude-sonnet" }] }), { status: 200 }),
        ),
      );
      vi.stubGlobal("fetch", fetchMock);
      try {
        renderApp({ loadCode: loader, hasRelay: true });
        await enter("oauthToken");
        await userEvent.click(document.getElementById("test-credential") ?? document.body);
        await act(async () => {
          await pause(0);
        });

        expect(loader).not.toHaveBeenCalled();
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(document.getElementById("credential-test-result")?.textContent).toContain(
          "Credential accepted (1 model)",
        );

        await userEvent.type(document.getElementById("credential") ?? document.body, "x");
        expect(document.getElementById("credential-test-result")).toBeNull();
      } finally {
        vi.stubGlobal("fetch", originalFetch);
      }
    });
  });

  describe("app version and auto-update", () => {
    const currentVersion: AppVersionInfo = {
      version: "v1.0.0",
      tag: "v1.0.0",
      releaseUrl: "https://github.com/Mearman/isomorphic-claude/releases/tag/v1.0.0",
      releasedAt: "2026-12-04T10:00:00Z",
      commit: "7c543c9",
      builtAt: "2026-12-04T10:01:00Z",
    };

    const nextVersion: AppVersionInfo = {
      version: "v1.1.0",
      tag: "v1.1.0",
      releaseUrl: "https://github.com/Mearman/isomorphic-claude/releases/tag/v1.1.0",
      releasedAt: "2026-12-04T11:30:00Z",
      commit: "4e25d2b",
      builtAt: "2026-12-04T11:31:00Z",
    };

    it("shows the app version in the header and auto-reloads on a clean idle tab when updated", async () => {
      const checkForUpdate = vi.fn(async () => Promise.resolve(nextVersion));
      const applyUpdate = vi.fn(() => undefined);

      renderApp({
        appVersion: currentVersion,
        checkForUpdate,
        applyUpdate,
      });

      expect(document.getElementById("app-version")?.textContent).toBe("v1.0.0");

      await act(async () => {
        await pause(0);
      });

      expect(checkForUpdate).toHaveBeenCalledTimes(1);
      expect(applyUpdate).toHaveBeenCalledWith(nextVersion);
    });

    it("shows the update notice instead of auto-reloading when the user has typed a draft or secret", async () => {
      const applyUpdate = vi.fn(() => undefined);
      let resolveCheck!: (value: AppVersionInfo | null) => void;
      const checkForUpdate = vi.fn(
        async () =>
          new Promise<AppVersionInfo | null>((resolve) => {
            resolveCheck = resolve;
          }),
      );

      renderApp({
        hasRelay: false,
        appVersion: currentVersion,
        checkForUpdate,
        applyUpdate,
      });

      await userEvent.type(document.getElementById("credential") ?? document.body, "secret-canary");
      resolveCheck(nextVersion);
      await act(async () => {
        await pause(0);
      });

      expect(applyUpdate).not.toHaveBeenCalled();
      expect(document.getElementById("app-update")?.textContent).toContain("v1.1.0");

      await userEvent.click(screen.getByRole("button", { name: "Reload" }));
      expect(applyUpdate).toHaveBeenCalledWith(nextVersion);
    });
  });
});
