import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { extractBunGraph } from "./bun-extract.ts";
import { findClaudeCandidates } from "./find-claude.ts";

/** The repository the package lives in: the snapshot sits beside it, not beside the package. */
const REPOSITORY = path.resolve(import.meta.dirname, "..", "..", "..", "..");
const MANIFEST_NAME = path.join(
  "browser-claude-code-snapshot-2026-11-16",
  "extract-manifest.sha256",
);
/** The manifest named by `EXTRACT_MANIFEST`, else the snapshot directory beside the repository or beside its worktrees directory. */
const MANIFEST =
  process.env["EXTRACT_MANIFEST"] ??
  [
    path.resolve(REPOSITORY, "..", MANIFEST_NAME),
    path.resolve(REPOSITORY, "..", "..", MANIFEST_NAME),
  ].find((candidate) => existsSync(candidate)) ??
  MANIFEST_NAME;
const VIRTUAL_ROOT = "/$bunfs/root";
/** The version of Claude Code the manifest was taken from: its hashes hold only for that build. */
const MANIFEST_VERSION = "2.1.309";

describe("extraction from an installed Claude Code", () => {
  it("matches the manifest of a known extraction, every entry by content hash", (context) => {
    const binary = findClaudeCandidates({ env: process.env, home: process.env["HOME"] ?? "" }).find(
      (candidate) => candidate.path.split(path.sep).includes(MANIFEST_VERSION),
    );
    if (binary === undefined || !existsSync(MANIFEST)) {
      context.skip(
        `needs an installed Claude Code ${MANIFEST_VERSION} (found: ${binary?.path ?? "none"}) and the manifest (${MANIFEST}, EXTRACT_MANIFEST overrides): neither is committed`,
      );

      return;
    }
    const wanted = readFileSync(MANIFEST, "utf8")
      .trim()
      .split("\n")
      .map((line) => {
        const [hash = "", name = ""] = line.split(/ {2}/);

        return `${hash} ${name}`;
      });
    const { modules } = extractBunGraph(readFileSync(binary.path));
    const got = new Set(
      modules.map(
        (module) =>
          `${createHash("sha256").update(module.bytes).digest("hex")} .${module.name.slice(VIRTUAL_ROOT.length)}`,
      ),
    );
    const matched = wanted.filter((line) => got.has(line));
    // The manifest is only meaningful for the version it was taken from: report which one ran, not the content.
    expect({ version: binary.path, matched: matched.length }).toEqual({
      version: binary.path,
      matched: wanted.length,
    });
  });
});
