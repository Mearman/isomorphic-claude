// @vitest-environment jsdom
import { act, cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LoadResult } from "claude-runtime/latest/orchestrator.ts";
import { App } from "./App.tsx";
import type { CodeLoader, ReleaseLister } from "./latest/loader.ts";
import { done, init, lines } from "./stream.fixtures.ts";
import { renderWithMantine } from "./testing/render.tsx";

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
});
