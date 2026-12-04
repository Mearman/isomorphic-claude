import { describe, expect, it } from "vitest";
import { parseGitHubRepo, resolveAppVersion } from "./app-version.ts";

describe("parseGitHubRepo", () => {
  it.each([
    ["https://github.com/Mearman/isomorphic-claude.git", "Mearman/isomorphic-claude"],
    ["https://github.com/Mearman/isomorphic-claude/", "Mearman/isomorphic-claude"],
    ["git@github.com:Mearman/isomorphic-claude.git", "Mearman/isomorphic-claude"],
    ["git@github.com-443:Mearman/isomorphic-claude.git", "Mearman/isomorphic-claude"],
    ["ssh://git@github.com/Mearman/isomorphic-claude.git", "Mearman/isomorphic-claude"],
    ["https://gitlab.example.com/group/project.git", null],
  ])("parses %s -> %s", (remote, expected) => {
    expect(parseGitHubRepo(remote)).toBe(expected);
  });
});

describe("resolveAppVersion", () => {
  const fixedNow = () => new Date("2026-12-04T11:30:00.000Z");

  it("uses explicit APP_* overrides from CI without calling git", () => {
    const info = resolveAppVersion({
      env: {
        APP_VERSION: "v1.1.0",
        APP_TAG: "v1.1.0",
        APP_RELEASE_URL: "https://github.com/Mearman/isomorphic-claude/releases/tag/v1.1.0",
        APP_RELEASED_AT: "2026-12-04T11:29:00Z",
        APP_COMMIT: "abc1234",
        APP_BUILT_AT: "2026-12-04T11:29:30Z",
      },
      now: fixedNow,
      git: () => {
        throw new Error("git should not be called when APP_* overrides are provided");
      },
    });

    expect(info).toEqual({
      version: "v1.1.0",
      tag: "v1.1.0",
      releaseUrl: "https://github.com/Mearman/isomorphic-claude/releases/tag/v1.1.0",
      releasedAt: "2026-12-04T11:29:00Z",
      commit: "abc1234",
      builtAt: "2026-12-04T11:29:30Z",
    });
  });

  it("resolves exact release tags from git fallback", () => {
    const info = resolveAppVersion({
      env: {},
      now: fixedNow,
      git: (args) => {
        const command = args.join(" ");
        if (command === "rev-parse --short HEAD") return "7c543c9";
        if (command === "describe --tags --abbrev=0") return "v1.0.0";
        if (command === "describe --tags --exact-match HEAD") return "v1.0.0";
        if (command === "remote get-url origin")
          return "git@github.com-443:Mearman/isomorphic-claude.git";
        if (command === "log -1 --format=%cI v1.0.0") return "2026-12-04T10:32:20Z";

        return null;
      },
    });

    expect(info).toEqual({
      version: "v1.0.0",
      tag: "v1.0.0",
      releaseUrl: "https://github.com/Mearman/isomorphic-claude/releases/tag/v1.0.0",
      releasedAt: "2026-12-04T10:32:20Z",
      commit: "7c543c9",
      builtAt: "2026-12-04T11:30:00.000Z",
    });
  });

  it("formats commits ahead of the latest tag as <tag>+<commit>", () => {
    const info = resolveAppVersion({
      env: { GITHUB_REPOSITORY: "Mearman/isomorphic-claude" },
      now: fixedNow,
      git: (args) => {
        const command = args.join(" ");
        if (command === "rev-parse --short HEAD") return "4e25d2b";
        if (command === "describe --tags --abbrev=0") return "v1.0.0";
        if (command === "describe --tags --exact-match HEAD") return null;
        if (command === "log -1 --format=%cI v1.0.0") return "2026-12-04T10:32:20Z";

        return null;
      },
    });

    expect(info.version).toBe("v1.0.0+4e25d2b");
    expect(info.tag).toBe("v1.0.0");
    expect(info.releaseUrl).toBe(
      "https://github.com/Mearman/isomorphic-claude/releases/tag/v1.0.0",
    );
  });

  it("falls back to commit or dev when no git tags exist", () => {
    const withCommit = resolveAppVersion({
      env: {},
      now: fixedNow,
      git: (args) => (args.join(" ") === "rev-parse --short HEAD" ? "deadbee" : null),
    });
    expect(withCommit).toEqual({
      version: "deadbee",
      tag: null,
      releaseUrl: null,
      releasedAt: "2026-12-04T11:30:00.000Z",
      commit: "deadbee",
      builtAt: "2026-12-04T11:30:00.000Z",
    });

    const bare = resolveAppVersion({
      env: {},
      now: fixedNow,
      git: () => null,
    });
    expect(bare.version).toBe("dev");
    expect(bare.commit).toBeNull();
    expect(bare.releaseUrl).toBeNull();
  });
});
