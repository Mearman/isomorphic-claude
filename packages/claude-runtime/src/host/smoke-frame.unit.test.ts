// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Loaded } from "../latest/orchestrator.ts";
import { createSmokeRun, runnerUrl } from "./smoke-frame.ts";

const candidate: Loaded = { version: "1.0.0", bundle: "export {};", assets: { "/$bunfs/a": "a" } };
const revoked: string[] = [];

beforeEach(() => {
  revoked.length = 0;
  URL.createObjectURL = () => "blob:test/candidate";
  URL.revokeObjectURL = (url) => {
    revoked.push(url);
  };
  Reflect.deleteProperty(window, "__SCENARIO");
});

afterEach(() => {
  document.body.replaceChildren();
});

/** The throwaway frame the run added. */
function frameOf(): HTMLIFrameElement {
  const frame = document.querySelector("iframe");
  if (frame === null) throw new Error("no frame");

  return frame;
}

/** Posts a message as the frame would. */
function fromFrame(frame: HTMLIFrameElement, data: unknown): void {
  window.dispatchEvent(new MessageEvent("message", { data, source: frame.contentWindow }));
}

const done = { type: "done", files: {}, errors: [] };

describe("createSmokeRun", () => {
  it("boots the candidate in a hidden frame with the arguments, and resolves with the exit and output", async () => {
    const pending = createSmokeRun(candidate)(["--version"], {
      signal: new AbortController().signal,
    });
    const frame = frameOf();

    expect(frame.hidden).toBe(true);
    expect(window.__SCENARIO).toMatchObject({
      args: ["--version"],
      bundleUrl: "blob:test/candidate",
      assets: { "/$bunfs/a": "a" },
    });

    fromFrame(frame, { ...done, out: { stdout: "1.0.0 (Claude Code)\n", stderr: "" }, exit: 0 });

    await expect(pending).resolves.toEqual({ exit: 0, stdout: "1.0.0 (Claude Code)\n" });
    expect(document.querySelector("iframe")).toBeNull();
    expect(revoked).toEqual(["blob:test/candidate"]);
  });

  it("resolves as a clean exit once the process has printed a version without exiting", async () => {
    const pending = createSmokeRun(candidate)(["--version"], {
      signal: new AbortController().signal,
    });
    const frame = frameOf();
    fromFrame(frame, { type: "progress", out: { stdout: "", stderr: "" }, files: {} });
    fromFrame(frame, {
      type: "progress",
      out: { stdout: "2.1.325 (Claude Code)\n", stderr: "" },
      files: {},
    });

    await expect(pending).resolves.toEqual({ exit: 0, stdout: "2.1.325 (Claude Code)\n" });
    expect(document.querySelector("iframe")).toBeNull();
    expect(revoked).toEqual(["blob:test/candidate"]);
  });

  it("ignores messages that are not from its frame, and progress that printed no version", async () => {
    const pending = createSmokeRun(candidate)(["--version"], {
      signal: new AbortController().signal,
    });
    const frame = frameOf();
    window.dispatchEvent(
      new MessageEvent("message", { data: { ...done, out: { stdout: "", stderr: "" }, exit: 0 } }),
    );
    fromFrame(frame, { type: "progress", out: { stdout: "", stderr: "" }, files: {} });
    fromFrame(frame, { ...done, out: { stdout: "x", stderr: "" }, exit: 3 });

    await expect(pending).resolves.toEqual({ exit: 3, stdout: "x" });
  });

  it("rejects, naming the first error, when the process never exited", async () => {
    const pending = createSmokeRun(candidate)(["--version"], {
      signal: new AbortController().signal,
    });
    fromFrame(frameOf(), {
      ...done,
      out: { stdout: "", stderr: "" },
      exit: null,
      errors: ["import: Error: synthetic boot failure"],
    });

    await expect(pending).rejects.toThrow("the bundle did not exit: import: Error: synthetic");
    expect(document.querySelector("iframe")).toBeNull();
  });

  it("removes the frame and revokes the URL when aborted", async () => {
    const controller = new AbortController();
    const pending = createSmokeRun(candidate)(["--version"], { signal: controller.signal });
    controller.abort();

    await expect(pending).rejects.toThrow("aborted");
    expect(document.querySelector("iframe")).toBeNull();
    expect(revoked).toEqual(["blob:test/candidate"]);
  });
});

describe("runnerUrl", () => {
  it("resolves runner.html against root, sub-path, relative and empty bases", () => {
    expect(runnerUrl("/")).toBe("/runner.html");
    expect(runnerUrl("/isomorphic-claude/")).toBe("/isomorphic-claude/runner.html");
    expect(runnerUrl("/isomorphic-claude")).toBe("/isomorphic-claude/runner.html");
    expect(runnerUrl("./")).toBe("./runner.html");
    expect(runnerUrl("")).toBe("./runner.html");
  });
});
