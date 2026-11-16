import { describe, expect, it } from "vitest";
import type { LoadProgress, LoadResult } from "isomorphic-claude-code/latest/orchestrator.ts";
import {
  applyProgress,
  describeLoading,
  describeSource,
  LOADING_START,
  sourceOf,
  type Loading,
} from "./source.ts";

describe("describeSource", () => {
  it("says exactly one of the three lines", () => {
    expect(describeSource({ kind: "build", version: "1.2.3" })).toBe("running build-time 1.2.3");
    expect(describeSource({ kind: "latest", version: "4.5.6", fromCache: false })).toBe(
      "running latest 4.5.6",
    );
    expect(
      describeSource({ kind: "fallback", version: "1.2.3", stage: "download", message: "boom" }),
    ).toBe("fell back to build-time 1.2.3: download: boom");
  });

  it("keeps only the first line of a message that carries a stack", () => {
    expect(
      describeSource({
        kind: "fallback",
        version: "1.2.3",
        stage: "smoke",
        message: "boot failed\n    at blob:http://x/y:1:1",
      }),
    ).toBe("fell back to build-time 1.2.3: smoke: boot failed");
  });

  it("says when the cache had the latest bundle", () => {
    expect(describeSource({ kind: "latest", version: "4.5.6", fromCache: true })).toBe(
      "running latest 4.5.6 (from cache)",
    );
  });
});

describe("describeLoading", () => {
  it("names the stage", () => {
    expect(describeLoading(LOADING_START)).toBe("latest: packument");
    expect(describeLoading({ stage: "bundle", read: 5, total: 9 })).toBe("latest: bundle");
  });

  it("shows the download's bytes in megabytes, with the total when the registry gave one", () => {
    expect(describeLoading({ stage: "download", read: 12_345_678, total: 160_000_000 })).toBe(
      "latest: download 12.3 of 160.0 MB",
    );
    expect(describeLoading({ stage: "download", read: 2_500_000, total: undefined })).toBe(
      "latest: download 2.5 MB",
    );
  });

  it("shows the download as a stage before any byte has arrived", () => {
    expect(describeLoading({ stage: "download", read: 0, total: 9 })).toBe("latest: download");
  });

  it("says when it is reading the build-time bundle after a failure", () => {
    expect(describeLoading({ stage: "fallback", read: 0, total: undefined })).toBe(
      "latest failed: reading the build-time bundle",
    );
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

  it("ignores a stage that finished, a cache report and a failure, and notes the fallback", () => {
    const loading: Loading = { stage: "bundle", read: 1, total: 2 };

    expect(applyProgress(loading, { kind: "stage", stage: "bundle", phase: "done" })).toBe(loading);
    expect(applyProgress(loading, { kind: "cache", hit: true, version: "1.0.0" })).toBe(loading);
    expect(
      applyProgress(loading, { kind: "failed", reason: { stage: "bundle", message: "m" } }),
    ).toBe(loading);
    expect(applyProgress(loading, { kind: "fallback" }).stage).toBe("fallback");
  });
});

describe("sourceOf", () => {
  it("takes the latest bundle and hands it to the frames", () => {
    const result: LoadResult = {
      source: "latest",
      version: "2.0.0",
      bundle: "code",
      assets: { "/$bunfs/a.txt": "a" },
      fromCache: true,
    };

    expect(sourceOf(result)).toEqual({
      source: { kind: "latest", version: "2.0.0", fromCache: true },
      chosen: { bundle: "code", assets: { "/$bunfs/a.txt": "a" } },
    });
  });

  it("runs the build-time bundle from its own address, with the reason when latest mode failed", () => {
    const build: LoadResult = { source: "build", version: "1.0.0", bundle: "b", assets: {} };

    expect(sourceOf(build)).toEqual({ source: { kind: "build", version: "1.0.0" }, chosen: null });
    expect(sourceOf({ ...build, reason: { stage: "smoke", message: "exit 1" } })).toEqual({
      source: { kind: "fallback", version: "1.0.0", stage: "smoke", message: "exit 1" },
      chosen: null,
    });
  });
});
