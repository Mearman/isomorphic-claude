/**
 * Builds the browser bundle from the installed Claude Code: `node src/cli/build-bundle.ts`.
 *
 * Finds the executable (`CLAUDE_BINARY`, `claude` on `PATH`, the Homebrew cask, `~/.local/share/claude/versions`), extracts its modules in memory, bundles them to `dist/cli.browser.mjs` and writes the text assets to `dist/assets.json` and the version to `dist/version.json`, which the page reads to name the build-time bundle. Nothing of the program's source is printed, and nothing is written outside `dist/`.
 */
import { build } from "esbuild";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bundleBrowser } from "isomorphic-claude-code/build/bundle.ts";
import { BunExtractError, extractBunGraph } from "isomorphic-claude-code/build/bun-extract.ts";
import type { BunGraph } from "isomorphic-claude-code/build/bun-extract.ts";
import { claudeVersion, findClaudeCandidates } from "isomorphic-claude-code/build/find-claude.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const DIST = path.join(ROOT, "dist");
/** The library the bundle is built from: the shims, the entry and the packages they import. */
const LIBRARY = path.join(ROOT, "packages", "isomorphic-claude-code");
const FAILED = 1;
const MAX_ERROR_LINES = 20;

/** The message of a thrown value. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Reads and extracts the first candidate whose layout is recognised, collecting why the others were not. */
function extractFirst(): { graph: BunGraph; executable: string; source: string } {
  const candidates = findClaudeCandidates({ env: process.env, home: homedir() });
  if (candidates.length === 0) {
    throw new Error(
      "no Claude Code executable found: set CLAUDE_BINARY, put `claude` on PATH, or install it with Homebrew or the native installer",
    );
  }
  const failures: string[] = [];
  for (const candidate of candidates) {
    try {
      return {
        graph: extractBunGraph(readFileSync(candidate.path)),
        executable: candidate.path,
        source: candidate.source,
      };
    } catch (error) {
      if (!(error instanceof BunExtractError)) {
        throw error;
      }
      failures.push(`${candidate.path} (${candidate.source}): ${error.message}`);
    }
  }
  throw new Error(`no Claude Code executable has a recognised layout:\n${failures.join("\n")}`);
}

/** Runs the build and prints its report. */
async function main(): Promise<void> {
  const { graph, executable, source } = extractFirst();
  const version = claudeVersion(graph.modules, graph.entryPointId, executable);
  console.log(
    `using Claude Code ${version} from ${executable} (${source}), ${String(graph.modules.length)} modules`,
  );
  const result = await bundleBrowser({
    modules: graph.modules,
    shimDir: path.join(LIBRARY, "src", "shims"),
    entryPoint: path.join(LIBRARY, "src", "entry", "browser-entry.ts"),
    packageDir: LIBRARY,
    build,
  });
  mkdirSync(DIST, { recursive: true });
  writeFileSync(path.join(DIST, "cli.browser.mjs"), result.code);
  writeFileSync(path.join(DIST, "assets.json"), JSON.stringify(result.assets));
  writeFileSync(path.join(DIST, "version.json"), JSON.stringify({ version }));
  console.log(
    `${String(result.warnings.length)} warnings, ${String(result.missing.length)} specifiers stubbed as missing${result.missing.length > 0 ? `: ${result.missing.join(", ")}` : ""}`,
  );
  console.log(`bundle ok ${version}`);
}

main().catch((error: unknown) => {
  console.error(
    `build failed: ${messageOf(error).split("\n").slice(0, MAX_ERROR_LINES).join("\n")}`,
  );
  process.exitCode = FAILED;
});
