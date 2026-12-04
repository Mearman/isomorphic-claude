// @vitest-environment jsdom
import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RunnerFrame } from "./RunnerFrame.tsx";
import { STARTING_FILES } from "claude-runtime/host/scenario.ts";
import type { Run } from "./state.ts";
import { renderWithMantine } from "./testing/render.tsx";

const created: string[] = [];
const revoked: string[] = [];

beforeEach(() => {
  created.length = 0;
  revoked.length = 0;
  Reflect.deleteProperty(window, "__SCENARIO");
  URL.createObjectURL = () => {
    const url = `blob:test/${String(created.length)}`;
    created.push(url);

    return url;
  };
  URL.revokeObjectURL = (url) => {
    revoked.push(url);
  };
});

afterEach(cleanup);

const scenario = { args: ["-p", "hi"], env: {}, files: STARTING_FILES, cwd: "/work", timeoutMs: 1 };

describe("RunnerFrame", () => {
  it("draws nothing without a run", () => {
    renderWithMantine(<RunnerFrame run={null} onMessage={vi.fn<() => void>()} />);

    expect(document.querySelector("iframe")).toBeNull();
  });

  it("keeps the bundle URL for the whole run while the run's state changes, as a hosted run's does with each line", () => {
    const run: Run = {
      id: 1,
      scenario,
      bundle: { bundle: "export {};", assets: {} },
      host: null,
      cuts: [],
      seen: 0,
    };
    const { rerender } = renderWithMantine(
      <RunnerFrame run={run} onMessage={vi.fn<() => void>()} />,
    );
    const madeBefore = created.length;
    rerender(<RunnerFrame run={{ ...run, seen: 10 }} onMessage={vi.fn<() => void>()} />);

    expect(created).toHaveLength(madeBefore);
    expect(revoked).not.toContain(created.at(-1));
  });

  it("hands the loaded bundle to the frame as a blob URL with its assets, and revokes it when the run ends", () => {
    const run: Run = {
      id: 1,
      scenario,
      bundle: { bundle: "export {};", assets: { "/$bunfs/a": "a" } },
      host: null,
      cuts: [],
      seen: 0,
    };
    const { rerender } = renderWithMantine(
      <RunnerFrame run={run} onMessage={vi.fn<() => void>()} />,
    );

    expect(window.__SCENARIO).toEqual({
      ...scenario,
      bundleUrl: created[0],
      assets: { "/$bunfs/a": "a" },
    });
    expect(revoked).toEqual([]);

    rerender(<RunnerFrame run={null} onMessage={vi.fn<() => void>()} />);
    expect(revoked).toEqual(created);
  });
});
