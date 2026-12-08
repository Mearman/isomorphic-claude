// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CACHE_DIRECTORY, DOWNLOAD_CACHE_DIRECTORY } from "claude-runtime/latest/cache.ts";
import type { LoadResult } from "claude-runtime/latest/orchestrator.ts";
import { App } from "./App.tsx";
import type { AppProps } from "./app-helpers.tsx";
import type { AppVersionInfo } from "./app-version.ts";
import type { PageSession } from "./persistence.ts";
import { RELAY_URL_STORAGE_KEY } from "./relay-storage.ts";
import type { CodeLoader, ReleaseLister } from "./latest/loader.ts";
import { assistant, done, init, lines } from "./stream.fixtures.ts";
import { renderWithMantine } from "./testing/render.tsx";

afterEach(cleanup);

const LOADED_RESULT: LoadResult = {
  version: "9.9.9",
  bundle: "export {};",
  assets: { "/$bunfs/a.txt": "a" },
  fromCache: false,
};

const instantLoader: CodeLoader = async () => Promise.resolve(LOADED_RESULT);
const noReleases: ReleaseLister = async () => Promise.resolve([]);

function renderApp(props: Partial<AppProps> = {}): void {
  renderWithMantine(<App loadCode={instantLoader} listReleases={noReleases} {...props} />);
}

async function pause(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function clickSend(): Promise<void> {
  await userEvent.click(screen.getByRole("button", { name: "Send" }));
  await act(async () => {
    await pause(0);
  });
}

async function openAdvanced(): Promise<void> {
  const trigger = document.getElementById("toggle-advanced");
  if (trigger !== null && trigger.getAttribute("aria-expanded") !== "true") {
    await userEvent.click(trigger);
  }
}

async function chooseCredentialKind(kind: string): Promise<void> {
  await userEvent.click(document.getElementById("credential-kind") ?? document.body);
  await waitFor(() => {
    if (document.querySelector(`[role="option"][data-value="${kind}"]`) === null) {
      throw new Error(`option ${kind} not mounted yet`);
    }
  });
  const option = document.querySelector(`[role="option"][data-value="${kind}"]`);
  if (!(option instanceof HTMLElement)) throw new Error(`missing option ${kind}`);
  await userEvent.click(option);
}

function setFieldValue(element: HTMLElement | null, value: string): void {
  if (element === null) throw new Error("missing form field");
  fireEvent.change(element, { target: { value } });
}

function fromFrame(frame: HTMLIFrameElement, data: unknown): void {
  act(() => {
    window.dispatchEvent(new MessageEvent("message", { data, source: frame.contentWindow }));
  });
}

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

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  URL.createObjectURL = () => "blob:test/code";
  URL.revokeObjectURL = () => undefined;
});

describe("App UX workflows", () => {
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

  it("persists a custom relay URL in localStorage and enables gateway mode on static hosting", async () => {
    const customRelay = "https://relay.example.test";
    renderApp({ hasRelay: false });
    await openAdvanced();
    setFieldValue(document.getElementById("relay-url"), customRelay);

    expect(window.localStorage.getItem(RELAY_URL_STORAGE_KEY)).toBe(customRelay);

    await chooseCredentialKind("gateway");
    expect(document.getElementById("gateway")).not.toBeNull();

    await clickSend();

    expect(window.__SCENARIO?.relay).toBe(`${customRelay}/relay`);
    expect(window.__SCENARIO?.env["ANTHROPIC_BASE_URL"]).toBe(`${customRelay}/gw/18081`);
    expect(window.__SCENARIO?.env["ANTHROPIC_API_KEY"]).toBe("sk-throwaway-loopback-gateway");
  });

  it("hides Local gateway on hosted Anthropic relays while routing runs through same-origin /relay", async () => {
    renderApp({ hasRelay: true, hasGateway: false });
    expect(document.getElementById("credential-kind")?.getAttribute("data-value")).toBe("apiKey");
    expect(document.getElementById("gateway")).toBeNull();

    await userEvent.click(document.getElementById("credential-kind") ?? document.body);
    expect(screen.queryByRole("option", { name: "Local gateway" })).toBeNull();
    const oauthOption = await screen.findByRole("option", { name: "Setup token (OAuth)" });
    await userEvent.click(oauthOption);

    setFieldValue(document.getElementById("credential"), "sk-ant-oat01-hosted");
    await clickSend();

    expect(window.__SCENARIO?.relay).toBe(`${window.location.origin}/relay`);
    expect(window.__SCENARIO?.loopback).toBeUndefined();
    expect(window.__SCENARIO?.env["CLAUDE_CODE_OAUTH_TOKEN"]).toBe("sk-ant-oat01-hosted");
  });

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

    setFieldValue(document.getElementById("credential"), "secret-canary");
    resolveCheck(nextVersion);
    await act(async () => {
      await pause(0);
    });

    expect(applyUpdate).not.toHaveBeenCalled();
    expect(document.getElementById("app-update")?.textContent).toContain("v1.1.0");

    await userEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(applyUpdate).toHaveBeenCalledWith(nextVersion);
  });

  it("auto-reloads an idle persisted session with restored turns once saves finish", async () => {
    const { session, finish } = slowSession();
    const restoredSnapshot = {
      files: { "/work/a.txt": "restored line" },
      turns: [
        { prompt: "earlier prompt", stdout: "", stderr: "", exit: 0, errors: [], stopped: false },
      ],
      sessionId: "prev-session",
    };
    vi.spyOn(session, "load").mockResolvedValue(restoredSnapshot);

    let resolveCheck!: (value: AppVersionInfo | null) => void;
    const checkForUpdate = vi.fn(
      async () =>
        new Promise<AppVersionInfo | null>((resolve) => {
          resolveCheck = resolve;
        }),
    );
    const applyUpdate = vi.fn(() => undefined);

    renderApp({
      session,
      appVersion: currentVersion,
      checkForUpdate,
      applyUpdate,
    });
    await act(async () => {
      await pause(0);
    });

    resolveCheck(nextVersion);
    await act(async () => {
      await pause(0);
    });
    expect(applyUpdate).toHaveBeenCalledWith(nextVersion);
    finish();
  });

  it("defers auto-reload while a session save is in flight and reloads once it finishes", async () => {
    const { session, finish, pending } = slowSession();
    let resolveCheck!: (value: AppVersionInfo | null) => void;
    const checkForUpdate = vi.fn(
      async () =>
        new Promise<AppVersionInfo | null>((resolve) => {
          resolveCheck = resolve;
        }),
    );
    const applyUpdate = vi.fn(() => undefined);

    renderApp({
      session,
      appVersion: currentVersion,
      checkForUpdate,
      applyUpdate,
    });
    await act(async () => {
      await pause(0);
    });

    await clickSend();
    const frame = document.querySelector("iframe");
    if (frame === null) throw new Error("no frame");
    fromFrame(frame, {
      type: "done",
      out: {
        stdout: lines(init, assistant({ type: "text", text: "saved reply" }), done),
        stderr: "",
      },
      exit: 0,
      errors: [],
    });
    await act(async () => {
      await pause(0);
    });
    expect(pending()).toBe(1);

    resolveCheck(nextVersion);
    await act(async () => {
      await pause(0);
    });
    expect(applyUpdate).not.toHaveBeenCalled();

    await act(async () => {
      finish();
      await pause(0);
    });
    expect(applyUpdate).toHaveBeenCalledWith(nextVersion);
  });

  it("fills #prompt when a starter prompt in #empty-state is clicked", async () => {
    renderApp();
    const starter = screen.getByRole("button", { name: "Explain the files in /work" });
    await userEvent.click(starter);

    expect(document.getElementById("prompt")).toHaveProperty("value", "Explain the files in /work");
  });

  it("edits, creates and deletes /work files in FileTree and persists via replaceFiles", async () => {
    let currentFiles: Readonly<Record<string, string>> = {};
    const replaceFiles = vi.fn<PageSession["replaceFiles"]>(async (files) => {
      currentFiles = { ...files };

      return Promise.resolve();
    });
    const session: PageSession = {
      id: "files-session",
      load: async () => Promise.resolve({ files: currentFiles, turns: [], sessionId: null }),
      adopt: () => undefined,
      seed: async () => Promise.resolve(),
      replaceFiles,
      save: async () => Promise.resolve(),
      watch: () => () => undefined,
    };
    renderApp({ session });
    await act(async () => {
      await pause(0);
    });

    await userEvent.click(screen.getByRole("button", { name: "Edit /work/a.txt" }));
    const editArea = screen.getByLabelText("Edit content of /work/a.txt");
    await userEvent.clear(editArea);
    await userEvent.type(editArea, "edited content");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(replaceFiles).toHaveBeenLastCalledWith({ "/work/a.txt": "edited content" });

    await userEvent.click(screen.getByRole("button", { name: "+ New file" }));
    setFieldValue(screen.getByLabelText("New file path"), "/work/note.txt");
    setFieldValue(screen.getByLabelText("New file content"), "fresh note");
    await userEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(replaceFiles).toHaveBeenLastCalledWith({
      "/work/a.txt": "edited content",
      "/work/note.txt": "fresh note",
    });

    await userEvent.click(screen.getByRole("button", { name: "Delete /work/note.txt" }));
    expect(replaceFiles).toHaveBeenLastCalledWith({ "/work/a.txt": "edited content" });
  });

  it("clears OPFS caches on #clear-cache and reloads Claude Code on the next message", async () => {
    const downloadEntryBytes = 512;
    const bundleEntryBytes = 1024;
    const directories = new Map<string, Map<string, number>>([
      [DOWNLOAD_CACHE_DIRECTORY, new Map([["claude.tgz", downloadEntryBytes]])],
      [CACHE_DIRECTORY, new Map([["bundle.mjs", bundleEntryBytes]])],
    ]);
    const fakeStorage = {
      getDirectory: async () =>
        Promise.resolve({
          getDirectoryHandle: async (name: string) => {
            const entries = directories.get(name);
            if (entries === undefined) {
              throw new DOMException("Missing directory", "NotFoundError");
            }

            return Promise.resolve({
              keys: async function* () {
                await Promise.resolve();
                for (const key of entries.keys()) yield key;
              },
              removeEntry: async (entryName: string) => {
                entries.delete(entryName);

                return Promise.resolve();
              },
              getFileHandle: async (entryName: string) =>
                Promise.resolve({
                  getFile: async () =>
                    Promise.resolve({
                      size: entries.get(entryName) ?? 0,
                      text: async () => Promise.resolve(""),
                    }),
                }),
            });
          },
        }),
    };
    const originalDescriptor = Object.getOwnPropertyDescriptor(navigator, "storage");
    Object.defineProperty(navigator, "storage", {
      configurable: true,
      value: fakeStorage,
    });
    const loader = vi.fn<CodeLoader>(instantLoader);
    try {
      renderApp({ loadCode: loader });
      await act(async () => {
        await pause(0);
      });
      expect(document.getElementById("version-cache")?.textContent).toContain("KB");

      await clickSend();
      expect(loader).toHaveBeenCalledTimes(1);
      const frame = document.querySelector("iframe");
      if (frame === null) throw new Error("no frame");
      fromFrame(frame, {
        type: "done",
        out: { stdout: lines(init, done), stderr: "" },
        exit: 0,
        errors: [],
      });
      await act(async () => {
        await pause(0);
      });

      await userEvent.click(document.getElementById("clear-cache") ?? document.body);
      await act(async () => {
        await pause(0);
      });
      expect(document.getElementById("version-cache")?.textContent).toBe("Cache: empty");

      await clickSend();
      expect(loader).toHaveBeenCalledTimes(2);
    } finally {
      if (originalDescriptor === undefined) {
        Reflect.deleteProperty(navigator, "storage");
      } else {
        Object.defineProperty(navigator, "storage", originalDescriptor);
      }
    }
  });
});
