import { describe, expect, it } from "vitest";
import type { LoadProgress, LoadResult } from "claude-runtime/latest/orchestrator.ts";
import {
  applyProgress,
  describeFailure,
  describeLoading,
  describeSource,
  LOADING_START,
  sourceOf,
  type Loading,
} from "./source.ts";

describe("describeSource", () => {
  it("says the version that runs", () => {
    expect(describeSource({ version: "4.5.6", fromCache: false })).toBe(
      "running Claude Code 4.5.6",
    );
  });

  it("says when the cache had the bundle", () => {
    expect(describeSource({ version: "4.5.6", fromCache: true })).toBe(
      "running Claude Code 4.5.6 (from cache)",
    );
  });
});

describe("describeFailure", () => {
  it("names the stage and keeps only the first line of a message that carries a stack", () => {
    expect(
      describeFailure({ stage: "smoke", message: "boot failed\n    at blob:http://x/y:1:1" }),
    ).toBe("could not load Claude Code: smoke: boot failed");
  });
});

describe("describeLoading", () => {
  it("names the stage", () => {
    expect(describeLoading(LOADING_START)).toBe("loading: packument");
    expect(describeLoading({ stage: "bundle", read: 5, total: 9 })).toBe("loading: bundle");
  });

  it("shows the download's bytes in megabytes, with the total when the registry gave one", () => {
    expect(describeLoading({ stage: "download", read: 12_345_678, total: 160_000_000 })).toBe(
      "loading: download 12.3 of 160.0 MB",
    );
    expect(describeLoading({ stage: "download", read: 2_500_000, total: undefined })).toBe(
      "loading: download 2.5 MB",
    );
  });

  it("shows the download as a stage before any byte has arrived", () => {
    expect(describeLoading({ stage: "download", read: 0, total: 9 })).toBe("loading: download");
  });

  it("shows a detail when present and appends elapsed seconds from two seconds onwards", () => {
    expect(describeLoading({ stage: "bundle", read: 0, total: undefined }, 1)).toBe(
      "loading: bundle",
    );
    expect(describeLoading({ stage: "bundle", read: 0, total: undefined }, 2)).toBe(
      "loading: bundle (2s)",
    );
    expect(
      describeLoading({
        stage: "bundle",
        read: 0,
        total: undefined,
        detail: "compiling esbuild-wasm",
      }),
    ).toBe("loading: bundle (compiling esbuild-wasm)");
    expect(
      describeLoading(
        {
          stage: "bundle",
          read: 0,
          total: undefined,
          detail: "compiling esbuild-wasm",
        },
        4,
      ),
    ).toBe("loading: bundle (compiling esbuild-wasm, 4s)");
    expect(
      describeLoading(
        {
          stage: "download",
          read: 5_000_000,
          total: 10_000_000,
          detail: "ignored",
        },
        5,
      ),
    ).toBe("loading: download 5.0 of 10.0 MB");
    expect(
      describeLoading(
        {
          stage: "download",
          read: 0,
          total: undefined,
          detail: "connecting",
        },
        3,
      ),
    ).toBe("loading: download (connecting, 3s)");
  });
});

describe("applyProgress", () => {
  const start = (
    stage: "packument" | "download" | "extract" | "bundle" | "smoke",
  ): LoadProgress => ({
    kind: "stage",
    stage,
    phase: "start",
  });

  it("follows the stages in order", () => {
    const stages = ["packument", "download", "extract", "bundle", "smoke"] as const;
    const seen = stages.map((stage) => applyProgress(LOADING_START, start(stage)).stage);

    expect(seen).toEqual(stages);
  });

  it("keeps the bytes through the stages that follow the download", () => {
    const downloading: Loading = { stage: "download", read: 8, total: 10 };

    expect(applyProgress(downloading, start("extract"))).toEqual({
      stage: "extract",
      read: 8,
      total: 10,
    });
  });

  it("takes the bytes of a download report", () => {
    expect(applyProgress(LOADING_START, { kind: "download", read: 4, total: undefined })).toEqual({
      stage: "download",
      read: 4,
      total: undefined,
    });
  });

  it("records a detail and clears it when a new stage or download begins", () => {
    const extracting: Loading = { stage: "extract", read: 1, total: 2 };
    const detailed = applyProgress(extracting, {
      kind: "detail",
      stage: "extract",
      detail: "parsing binary (1.0 MB)",
    });

    expect(detailed).toEqual({
      stage: "extract",
      read: 1,
      total: 2,
      detail: "parsing binary (1.0 MB)",
    });
    expect(
      applyProgress(detailed, {
        kind: "detail",
        stage: "extract",
        detail: "parsing binary (1.0 MB)",
      }),
    ).toBe(detailed);
    expect(applyProgress(detailed, start("bundle"))).toEqual({
      stage: "bundle",
      read: 1,
      total: 2,
    });
    expect(applyProgress(detailed, { kind: "download", read: 3, total: 4 })).toEqual({
      stage: "download",
      read: 3,
      total: 4,
    });
  });

  it("ignores a stage that finished, a cache report and a failure", () => {
    const loading: Loading = { stage: "bundle", read: 1, total: 2 };

    expect(applyProgress(loading, { kind: "stage", stage: "bundle", phase: "done" })).toBe(loading);
    expect(applyProgress(loading, { kind: "cache", hit: true, version: "1.0.0" })).toBe(loading);
    expect(
      applyProgress(loading, { kind: "failed", reason: { stage: "bundle", message: "m" } }),
    ).toBe(loading);
  });

  it("records a pre-patching download cache hit and preserves downloadFromCache across build stages", () => {
    const cached = applyProgress(LOADING_START, {
      kind: "download-cache",
      hit: true,
      version: "2.1.336",
    });
    expect(cached).toEqual({
      stage: "download",
      read: 0,
      total: undefined,
      detail: "loaded from browser cache",
      downloadFromCache: true,
    });

    const extracting = applyProgress(cached, start("extract"));
    expect(extracting).toEqual({
      stage: "extract",
      read: 0,
      total: undefined,
      downloadFromCache: true,
    });

    const missed = applyProgress(LOADING_START, {
      kind: "download-cache",
      hit: false,
      version: "2.1.336",
    });
    expect(missed).toBe(LOADING_START);
  });
});

describe("sourceOf", () => {
  it("takes the version and hands the bundle to the frames", () => {
    const result: LoadResult = {
      version: "2.0.0",
      bundle: "code",
      assets: { "/$bunfs/a.txt": "a" },
      fromCache: true,
    };

    expect(sourceOf(result)).toEqual({
      source: { version: "2.0.0", fromCache: true },
      chosen: { bundle: "code", assets: { "/$bunfs/a.txt": "a" } },
    });
  });
});
