// @vitest-environment jsdom
import { act, cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LoadResult } from "claude-runtime/latest/orchestrator.ts";
import { App } from "./App.tsx";
import type { CodeLoader, ReleaseLister } from "./latest/loader.ts";
import { done, init, lines } from "./stream.fixtures.ts";
import { renderWithMantine } from "./testing/render.tsx";

const terminalStats = { constructCount: 0, disposeCount: 0 };

vi.mock("@xterm/xterm", () => {
  class MockTerminal {
    constructor() {
      terminalStats.constructCount += 1;
    }

    open(): void {
      return undefined;
    }

    write(): void {
      return undefined;
    }

    focus(): void {
      return undefined;
    }

    dispose(): void {
      terminalStats.disposeCount += 1;
    }

    onData(): { dispose: () => void } {
      return { dispose: () => undefined };
    }

    registerLinkProvider(): { dispose: () => void } {
      return { dispose: () => undefined };
    }
  }

  return { Terminal: MockTerminal };
});

afterEach(cleanup);

const loadedResult: LoadResult = {
  version: "9.9.9",
  bundle: "export {};",
  assets: { "/$bunfs/a.txt": "a" },
  fromCache: false,
};

const instantLoader: CodeLoader = async () => Promise.resolve(loadedResult);
const noReleases: ReleaseLister = async () => Promise.resolve([]);

beforeEach(() => {
  terminalStats.constructCount = 0;
  terminalStats.disposeCount = 0;
  URL.createObjectURL = () => "blob:test/code";
  URL.revokeObjectURL = () => undefined;
});

function fromFrame(frame: HTMLIFrameElement, data: unknown): void {
  act(() => {
    window.dispatchEvent(new MessageEvent("message", { data, source: frame.contentWindow }));
  });
}

describe("App sign-in banner", () => {
  it("shows #sign-in-banner on open-url messages and clears it on dismiss or exit", async () => {
    renderWithMantine(<App loadCode={instantLoader} listReleases={noReleases} />);
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await act(async () => {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
    });
    const frame = document.querySelector("iframe");
    if (frame === null) throw new Error("no frame");

    fromFrame(frame, {
      type: "open-url",
      url: "https://claude.ai/oauth/authorize?code=true",
    });

    const banner = document.getElementById("sign-in-banner");
    expect(banner?.textContent).toContain("https://claude.ai/oauth/authorize?code=true");
    expect(document.getElementById("open-sign-in")).not.toBeNull();
    expect(document.getElementById("copy-sign-in-link")).not.toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(document.getElementById("sign-in-banner")).toBeNull();

    fromFrame(frame, {
      type: "open-url",
      url: "https://claude.ai/oauth/authorize?code=true",
    });
    expect(document.getElementById("sign-in-banner")).not.toBeNull();

    fromFrame(frame, {
      type: "done",
      out: { stdout: lines(init, done), stderr: "" },
      exit: 0,
      files: { "/work/a.txt": "x" },
      errors: [],
    });
    expect(document.getElementById("sign-in-banner")).toBeNull();
  });

  it("keeps TerminalView mounted across sign-in banner open/dismiss/exit cycles and deduplicates tty sign-in URLs", async () => {
    renderWithMantine(<App loadCode={instantLoader} listReleases={noReleases} />);
    await userEvent.click(screen.getByRole("button", { name: "Terminal" }));
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await act(async () => {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
    });

    const frame = document.querySelector("iframe");
    if (frame === null) throw new Error("no frame");
    const terminalNode = document.getElementById("terminal");
    expect(terminalNode).not.toBeNull();
    expect(terminalStats.constructCount).toBe(1);
    expect(terminalStats.disposeCount).toBe(0);

    const bytes = (text: string): Uint8Array => new Uint8Array(new TextEncoder().encode(text));
    fromFrame(frame, {
      type: "tty",
      data: bytes("Open https://claude.ai/oauth/authorize?code=true&state=abc to sign in\r\n"),
    });
    expect(document.getElementById("sign-in-banner")).not.toBeNull();
    expect(document.getElementById("terminal")).toBe(terminalNode);
    expect(terminalStats.constructCount).toBe(1);
    expect(terminalStats.disposeCount).toBe(0);

    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(document.getElementById("sign-in-banner")).toBeNull();
    expect(document.getElementById("terminal")).toBe(terminalNode);

    // Subsequent terminal output while the previous URL remains in the tail must not reopen a dismissed banner.
    fromFrame(frame, {
      type: "tty",
      data: bytes("Paste code here if prompted > "),
    });
    expect(document.getElementById("sign-in-banner")).toBeNull();

    // An explicit open-url message still opens the banner, and exit clears it without remounting xterm.
    fromFrame(frame, {
      type: "open-url",
      url: "https://claude.ai/oauth/authorize?code=true&state=abc",
    });
    expect(document.getElementById("sign-in-banner")).not.toBeNull();
    expect(document.getElementById("terminal")).toBe(terminalNode);

    fromFrame(frame, {
      type: "done",
      out: { stdout: "", stderr: "" },
      exit: 0,
      files: { "/work/a.txt": "x" },
      errors: [],
    });
    expect(document.getElementById("sign-in-banner")).toBeNull();
    expect(document.getElementById("terminal")).toBe(terminalNode);
    expect(terminalStats.constructCount).toBe(1);
    expect(terminalStats.disposeCount).toBe(0);
  });
});
