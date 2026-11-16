// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LoadProgress, LoadResult } from "isomorphic-claude-code/latest/orchestrator.ts";
import { App } from "./App.tsx";
import type { LatestLoader, LatestRequest } from "./latest/loader.ts";
import { assistant, done, init, lines } from "./stream.fixtures.ts";

afterEach(cleanup);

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
    render(<App />);

    expect(status()).toBe("idle");
    expect(document.getElementById("files")?.textContent).toContain("/work/a.txt");
    expect(document.querySelector("iframe")).toBeNull();
  });

  it("runs a message: hands the scenario to a frame, follows its messages and ends with the exit code", async () => {
    render(<App />);
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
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

  it("ignores messages that are not from the frame or do not match the protocol", async () => {
    render(<App />);
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    const frame = document.querySelector("iframe");
    if (frame === null) throw new Error("no frame");
    act(() => {
      window.dispatchEvent(new MessageEvent("message", { data: { type: "done", exit: 0 } }));
    });
    fromFrame(frame, { type: "nonsense" });

    expect(status()).toBe("running");
  });

  it("stops on Escape and removes the frame", async () => {
    render(<App />);
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await userEvent.keyboard("{Escape}");

    expect(status()).toBe("stopped");
    expect(document.querySelector("iframe")).toBeNull();
    expect(screen.getByText("stopped", { selector: "div" })).toBeTruthy();
  });

  it("does not run with a gateway port out of range", async () => {
    render(<App />);
    const gateway = document.getElementById("gateway");
    if (gateway === null) throw new Error("no #gateway");
    await userEvent.clear(gateway);
    await userEvent.type(gateway, "80");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));

    expect(status()).toBe("the gateway port is a number from 1024 to 65535");
    expect(document.querySelector("iframe")).toBeNull();
  });
});

/** A loader the test settles by hand, which records what it was asked and lets the test report progress. */
function controlledLoader(): {
  loader: LatestLoader;
  calls: LatestRequest[];
  progress: (progress: LoadProgress) => void;
  settle: (result: LoadResult) => Promise<void>;
} {
  const calls: LatestRequest[] = [];
  let report: (progress: LoadProgress) => void = () => undefined;
  let resolve: (result: LoadResult) => void = () => undefined;
  const loader: LatestLoader = async (request, onProgress) => {
    calls.push(request);
    report = onProgress;

    return new Promise<LoadResult>((finish) => {
      resolve = finish;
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
  };
}

const latestResult: LoadResult = {
  source: "latest",
  version: "9.9.9",
  bundle: "export {};",
  assets: { "/$bunfs/a.txt": "a" },
  fromCache: false,
};

function source(): string | null | undefined {
  return document.getElementById("source")?.textContent;
}

async function turnLatestOn(): Promise<void> {
  await userEvent.click(screen.getByRole("button", { name: "Latest" }));
}

describe("App with latest mode", () => {
  beforeEach(() => {
    URL.createObjectURL = () => "blob:test/latest";
    URL.revokeObjectURL = () => undefined;
  });

  it("has no Latest control without a loader", () => {
    render(<App />);

    expect(document.getElementById("latest")).toBeNull();
  });

  it("with Latest off, runs as before: the loader is not called and there is no source line", async () => {
    const { loader, calls } = controlledLoader();
    render(<App loadLatest={loader} />);
    await userEvent.click(screen.getByRole("button", { name: "Send" }));

    expect(calls).toEqual([]);
    expect(source()).toBeUndefined();
    expect(status()).toBe("running");
    expect(window.__SCENARIO?.bundleUrl).toBeUndefined();
  });

  it("loads before the first run, shows each stage, then runs the frame on the latest bundle", async () => {
    const { loader, calls, progress, settle } = controlledLoader();
    render(<App loadLatest={loader} />);
    await turnLatestOn();
    await userEvent.click(screen.getByRole("button", { name: "Send" }));

    expect(calls).toEqual([{ registry: "https://registry.npmjs.org", platform: "linux-x64" }]);
    expect(status()).toBe("latest: packument");
    expect(document.querySelector("iframe")).toBeNull();
    expect(document.getElementById("stop")).not.toBeNull();

    progress({ kind: "download", read: 1_500_000, total: 3_000_000 });
    expect(status()).toBe("latest: download 1.5 of 3.0 MB");
    progress({ kind: "stage", stage: "smoke", phase: "start" });
    expect(status()).toBe("latest: smoke");

    await settle(latestResult);

    expect(source()).toBe("running latest 9.9.9");
    expect(status()).toBe("running");
    expect(document.querySelector("iframe")).not.toBeNull();
    expect(window.__SCENARIO).toMatchObject({
      bundleUrl: "blob:test/latest",
      assets: { "/$bunfs/a.txt": "a" },
    });
  });

  it("uses the registry and platform that were typed and picked", async () => {
    const { loader, calls } = controlledLoader();
    render(<App loadLatest={loader} />);
    await turnLatestOn();
    const registry = document.getElementById("registry");
    if (registry === null) throw new Error("no #registry");
    await userEvent.clear(registry);
    await userEvent.type(registry, "http://127.0.0.1:4873");
    await userEvent.click(screen.getByRole("button", { name: /platform/ }));
    await userEvent.click(screen.getByRole("option", { name: "darwin-arm64" }));
    await userEvent.click(screen.getByRole("button", { name: "Send" }));

    expect(calls).toEqual([{ registry: "http://127.0.0.1:4873", platform: "darwin-arm64" }]);
  });

  it("falls back without blocking the run: the source line says why and the frame uses the build-time bundle", async () => {
    const { loader, settle } = controlledLoader();
    render(<App loadLatest={loader} />);
    await turnLatestOn();
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await settle({
      source: "build",
      version: "1.0.0",
      bundle: "b",
      assets: {},
      reason: { stage: "download", message: "https://x/y.tgz answered 500" },
    });

    expect(source()).toBe("fell back to build-time 1.0.0: download: https://x/y.tgz answered 500");
    expect(status()).toBe("running");
    expect(document.querySelector("iframe")).not.toBeNull();
    expect(window.__SCENARIO?.bundleUrl).toBeUndefined();
  });

  it("loads once: a second message runs on the bundle already chosen", async () => {
    const { loader, calls, settle } = controlledLoader();
    render(<App loadLatest={loader} />);
    await turnLatestOn();
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await settle(latestResult);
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
    await userEvent.click(screen.getByRole("button", { name: "Send" }));

    expect(calls).toHaveLength(1);
    expect(status()).toBe("running");
    expect(window.__SCENARIO?.bundleUrl).toBe("blob:test/latest");
  });

  it("does not load for a gateway port the next message would refuse", async () => {
    const { loader, calls } = controlledLoader();
    render(<App loadLatest={loader} />);
    await turnLatestOn();
    const gateway = document.getElementById("gateway");
    if (gateway === null) throw new Error("no #gateway");
    await userEvent.clear(gateway);
    await userEvent.type(gateway, "80");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));

    expect(calls).toEqual([]);
    expect(status()).toBe("the gateway port is a number from 1024 to 65535");
  });

  it("stops the loader on Escape: nothing runs, and what it finishes with is ignored", async () => {
    const { loader, settle } = controlledLoader();
    render(<App loadLatest={loader} />);
    await turnLatestOn();
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await userEvent.keyboard("{Escape}");

    expect(status()).toBe("stopped");
    await settle(latestResult);
    expect(status()).toBe("stopped");
    expect(source()).toBeUndefined();
    expect(document.querySelector("iframe")).toBeNull();
  });

  it("says so when not even the build-time bundle could be read", async () => {
    const failing = vi
      .fn<LatestLoader>()
      .mockRejectedValue(new Error("/version.json answered 404"));
    render(<App loadLatest={failing} />);
    await turnLatestOn();
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await act(async () => Promise.resolve());

    expect(status()).toBe("latest: /version.json answered 404");
    expect(document.querySelector("iframe")).toBeNull();
  });
});
