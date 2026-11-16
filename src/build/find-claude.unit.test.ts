import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { BunModule } from "./bun-extract.ts";
import { claudeVersion, findClaudeCandidates } from "./find-claude.ts";

let home = "";

/** Creates a file with its parent directories and returns its path. */
function touch(...parts: readonly string[]): string {
  const file = path.join(home, ...parts);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "x");

  return file;
}

beforeAll(() => {
  home = realpathSync(mkdtempSync(path.join(tmpdir(), "find-claude-")));
});

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("findClaudeCandidates", () => {
  it("finds nothing in an empty installation", () => {
    expect(
      findClaudeCandidates({ env: { PATH: "" }, home, caskroom: path.join(home, "none") }),
    ).toEqual([]);
  });

  it("uses CLAUDE_BINARY alone when it names a file", () => {
    const file = touch("explicit", "claude");
    expect(findClaudeCandidates({ env: { CLAUDE_BINARY: file }, home })).toEqual([
      { path: path.join(path.dirname(file), "claude"), source: "CLAUDE_BINARY" },
    ]);
    expect(
      findClaudeCandidates({ env: { CLAUDE_BINARY: path.join(home, "missing") }, home }),
    ).toEqual([]);
  });

  it("resolves a symbolic link on PATH, then lists cask and native versions newest first", () => {
    const target = touch(".local", "share", "claude", "versions", "2.1.9");
    touch(".local", "share", "claude", "versions", "2.1.10");
    touch(".local", "share", "claude", "versions", "not-a-version");
    mkdirSync(path.join(home, "bin"));
    symlinkSync(target, path.join(home, "bin", "claude"));
    touch("cask", "1.0.0", "claude");
    touch("cask", "1.2.0", "claude");
    const found = findClaudeCandidates({
      env: { PATH: path.join(home, "bin") },
      home,
      caskroom: path.join(home, "cask"),
    }).map((candidate) => [path.relative(home, candidate.path), candidate.source]);
    expect(found).toEqual([
      [path.join(".local", "share", "claude", "versions", "2.1.9"), "PATH"],
      [path.join("cask", "1.2.0", "claude"), "Homebrew cask"],
      [path.join("cask", "1.0.0", "claude"), "Homebrew cask"],
      [
        path.join(".local", "share", "claude", "versions", "2.1.10"),
        "~/.local/share/claude/versions",
      ],
    ]);
  });
});

describe("claudeVersion", () => {
  const entry = (text: string): readonly BunModule[] => [
    { name: "/$bunfs/root/cli", bytes: new TextEncoder().encode(text), loader: 1, format: "esm" },
  ];

  it("prefers the version the entry module declares", () => {
    expect(claudeVersion(entry('x={VERSION:"3.4.5"}'), 0, "/a/1.2.3/claude")).toBe("3.4.5");
  });

  it("falls back to a version in the path, then to unknown", () => {
    expect(claudeVersion(entry("nothing"), 0, "/a/1.2.3/claude")).toBe("1.2.3");
    expect(claudeVersion(entry("nothing"), 0, "/a/claude")).toBe("unknown");
    expect(claudeVersion([], 0, "/a/claude")).toBe("unknown");
  });
});
