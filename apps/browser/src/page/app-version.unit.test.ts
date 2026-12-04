import { describe, expect, it } from "vitest";
import {
  appVersionSchema,
  buildKeyOf,
  describeVersionAge,
  formatAge,
  formatUtcTimestamp,
  isUpdateAvailable,
  type AppVersionInfo,
} from "./app-version.ts";

describe("formatAge", () => {
  const now = Date.parse("2026-12-04T12:00:00Z");

  it.each([
    ["2026-12-04T11:59:30Z", "just now"],
    ["2026-12-04T12:05:00Z", "just now"],
    ["2026-12-04T11:59:00Z", "1 minute ago"],
    ["2026-12-04T11:48:00Z", "12 minutes ago"],
    ["2026-12-04T11:00:00Z", "1 hour ago"],
    ["2026-12-04T09:00:00Z", "3 hours ago"],
    ["2026-12-03T12:00:00Z", "1 day ago"],
    ["2026-11-29T12:00:00Z", "5 days ago"],
    ["2026-11-04T12:00:00Z", "1 month ago"],
    ["2026-09-04T12:00:00Z", "3 months ago"],
    ["2025-12-04T12:00:00Z", "1 year ago"],
    ["2024-11-04T12:00:00Z", "2 years ago"],
    ["not-a-date", "unknown age"],
  ])("formats %s -> %s", (timestamp, expected) => {
    expect(formatAge(timestamp, now)).toBe(expected);
  });
});

describe("formatUtcTimestamp", () => {
  it("formats ISO timestamps as YYYY-MM-DD HH:MM UTC", () => {
    expect(formatUtcTimestamp("2026-12-04T11:22:33.000Z")).toBe("2026-12-04 11:22 UTC");
    expect(formatUtcTimestamp("invalid")).toBe("");
  });
});

describe("describeVersionAge", () => {
  const now = Date.parse("2026-12-04T12:00:00Z");

  it("describes an exact release build", () => {
    const info: AppVersionInfo = {
      version: "v1.0.0",
      tag: "v1.0.0",
      releaseUrl: "https://github.com/Mearman/isomorphic-claude/releases/tag/v1.0.0",
      releasedAt: "2026-12-04T11:00:00Z",
      commit: "7c543c9",
      builtAt: "2026-12-04T11:01:00Z",
    };

    expect(describeVersionAge(info, now)).toBe("Released 1 hour ago (2026-12-04 11:00 UTC)");
  });

  it("describes a build ahead of the latest tag", () => {
    const info: AppVersionInfo = {
      version: "v1.0.0+4e25d2b",
      tag: "v1.0.0",
      releaseUrl: "https://github.com/Mearman/isomorphic-claude/releases/tag/v1.0.0",
      releasedAt: "2026-12-04T10:00:00Z",
      commit: "4e25d2b",
      builtAt: "2026-12-04T11:48:00Z",
    };

    expect(describeVersionAge(info, now)).toBe(
      "Built 12 minutes ago · v1.0.0 released 2 hours ago",
    );
  });

  it("describes an untagged local build", () => {
    const info: AppVersionInfo = {
      version: "dev",
      tag: null,
      releaseUrl: null,
      releasedAt: "2026-12-04T11:55:00Z",
      commit: null,
      builtAt: "2026-12-04T11:55:00Z",
    };

    expect(describeVersionAge(info, now)).toBe("Built 5 minutes ago (2026-12-04 11:55 UTC)");
  });
});

describe("isUpdateAvailable", () => {
  const current: AppVersionInfo = {
    version: "v1.0.0",
    tag: "v1.0.0",
    releaseUrl: "https://github.com/Mearman/isomorphic-claude/releases/tag/v1.0.0",
    releasedAt: "2026-12-04T10:32:20Z",
    commit: "7c543c9",
    builtAt: "2026-12-04T10:32:30Z",
  };

  it("returns false for identical build metadata", () => {
    expect(appVersionSchema.parse(current)).toEqual(current);
    expect(isUpdateAvailable(current, { ...current })).toBe(false);
  });

  it("returns true when version, commit, or builtAt changes", () => {
    const next = { ...current, version: "v1.1.0", commit: "4e25d2b" };
    expect(buildKeyOf(next)).not.toBe(buildKeyOf(current));
    expect(isUpdateAvailable(current, next)).toBe(true);
    expect(isUpdateAvailable(current, { ...current, builtAt: "2026-12-04T10:40:00Z" })).toBe(true);
  });
});
