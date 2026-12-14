import { describe, expect, it } from "vitest";
import {
  CLAUDE_VERSIONS,
  classifyClaudeVersion,
  compareSemver,
  describeVersionCompatibility,
  isSemverInRange,
  parseSemver,
  type ClaudeVersionsManifest,
} from "./versions.ts";

const MANIFEST: ClaudeVersionsManifest = {
  minTested: "2.1.309",
  latestTested: "2.1.332",
  knownBroken: { "2.1.335": "missing Bun module" },
};

describe("CLAUDE_VERSIONS", () => {
  it("loads valid semver bounds with minTested <= latestTested", () => {
    expect(parseSemver(CLAUDE_VERSIONS.minTested)).not.toBeNull();
    expect(parseSemver(CLAUDE_VERSIONS.latestTested)).not.toBeNull();
    expect(
      compareSemver(CLAUDE_VERSIONS.minTested, CLAUDE_VERSIONS.latestTested),
    ).toBeLessThanOrEqual(0);
  });

  it("records AOT-compiled releases 2.1.339 through 2.1.346 as known-broken while keeping 2.1.337 latestTested", () => {
    expect(CLAUDE_VERSIONS.latestTested).toBe("2.1.337");
    for (const version of ["2.1.339", "2.1.340", "2.1.341", "2.1.345", "2.1.346"]) {
      expect(classifyClaudeVersion(version)).toMatchObject({ status: "known-broken" });
      expect(describeVersionCompatibility(version)).toContain("known incompatible");
    }
  });
});

describe("parseSemver and compareSemver", () => {
  it("parses release versions and rejects tags", () => {
    expect(parseSemver("2.1.332")).toEqual([2, 1, 332]);
    expect(parseSemver("2.1.336-beta.1")).toEqual([2, 1, 336]);
    expect(parseSemver("latest")).toBeNull();
    expect(parseSemver("stable")).toBeNull();
  });

  it("orders semver tuples numerically", () => {
    expect(compareSemver("2.1.9", "2.1.10")).toBe(-1);
    expect(compareSemver("2.1.336", "2.1.332")).toBe(1);
    expect(compareSemver("2.1.332", "2.1.332")).toBe(0);
    expect(compareSemver("latest", "2.1.332")).toBe(0);
  });
});

describe("isSemverInRange", () => {
  it("checks inclusive since and until bounds and keeps dist-tags", () => {
    expect(isSemverInRange("2.1.332", { since: "2.1.333" })).toBe(false);
    expect(isSemverInRange("2.1.333", { since: "2.1.333" })).toBe(true);
    expect(isSemverInRange("2.1.336", { since: "2.1.333", until: "2.1.336" })).toBe(true);
    expect(isSemverInRange("2.1.337", { until: "2.1.336" })).toBe(false);
    expect(isSemverInRange("latest", { since: "2.1.333", until: "2.1.335" })).toBe(true);
  });
});

describe("classifyClaudeVersion and describeVersionCompatibility", () => {
  it("classifies verified, known-broken, tags, and out-of-range versions", () => {
    expect(classifyClaudeVersion("2.1.309", MANIFEST)).toEqual({ status: "verified" });
    expect(classifyClaudeVersion("2.1.332", MANIFEST)).toEqual({ status: "verified" });
    expect(classifyClaudeVersion("2.1.335", MANIFEST)).toEqual({
      status: "known-broken",
      reason: "missing Bun module",
    });
    expect(classifyClaudeVersion("latest", MANIFEST)).toEqual({ status: "tag" });
    expect(classifyClaudeVersion("2.1.336", MANIFEST)).toEqual({ status: "untested-newer" });
    expect(classifyClaudeVersion("2.0.0", MANIFEST)).toEqual({ status: "untested-older" });

    expect(describeVersionCompatibility("2.1.332", MANIFEST)).toBe(
      "verified (tested 2.1.309 to 2.1.332)",
    );
    expect(describeVersionCompatibility("latest", MANIFEST)).toBe(
      "tracks unverified latest tag (latest verified is 2.1.332)",
    );
    expect(describeVersionCompatibility("2.1.336", MANIFEST)).toBe(
      "untested newer release (latest verified is 2.1.332)",
    );
    expect(describeVersionCompatibility("2.0.0", MANIFEST)).toBe(
      "older than tested minimum 2.1.309",
    );
    expect(describeVersionCompatibility("2.1.335", MANIFEST)).toBe(
      "known incompatible: missing Bun module (latest verified is 2.1.332)",
    );
  });
});
