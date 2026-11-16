/**
 * Finds an installed Claude Code executable and reads its version. Uses Node's file system, so it is for the build command and its tests, not the browser.
 */
import { readdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { BunModule } from "./bun-extract.ts";

/** A place an executable was found. */
export interface ClaudeCandidate {
  /** The resolved path of the executable, with symbolic links followed. */
  readonly path: string;
  /** How it was found, for the build's report. */
  readonly source: string;
}

/** The inputs of the search, injectable so tests need no real installation. */
export interface FindOptions {
  /** The environment: `CLAUDE_BINARY` and `PATH` are read. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The user's home directory. */
  readonly home: string;
  /** The Homebrew cask directory holding one directory per version; defaults to the Apple-silicon location. */
  readonly caskroom?: string;
}

const DEFAULT_CASKROOM = "/opt/homebrew/Caskroom/claude-code";

/** The real path of `candidate` when it is a regular file, else undefined. */
function regularFile(candidate: string): string | undefined {
  try {
    const real = realpathSync(candidate);

    return statSync(real).isFile() ? real : undefined;
  } catch {
    return undefined;
  }
}

/** The names in `directory`, or none when it cannot be read. */
function entries(directory: string): readonly string[] {
  try {
    return readdirSync(directory);
  } catch {
    return [];
  }
}

const VERSION = /^\d+\.\d+\.\d+$/;

/** The numeric components of a `major.minor.patch` version. */
function components(version: string): readonly number[] {
  return version.split(".").map(Number);
}

/** Orders version-named directory entries from the newest down, ignoring any that are not versions. */
function newestFirst(names: readonly string[]): readonly string[] {
  return names
    .filter((name) => VERSION.test(name))
    .toSorted((a, b) => {
      const left = components(a);
      const right = components(b);
      const at = left.findIndex((part, index) => part !== right[index]);

      return at === -1 ? 0 : (right[at] ?? 0) - (left[at] ?? 0);
    });
}

/**
 * Lists the installed Claude Code executables in the order the build tries them: `CLAUDE_BINARY` alone when it is set, else `claude` on `PATH`, then the Homebrew cask versions (newest first), then `~/.local/share/claude/versions` (newest first).
 * @param options - The environment, the home directory and optionally the cask directory.
 * @returns Existing regular files only, without duplicates; empty when nothing is installed.
 */
export function findClaudeCandidates(options: FindOptions): readonly ClaudeCandidate[] {
  const explicit = options.env["CLAUDE_BINARY"];
  if (explicit !== undefined && explicit !== "") {
    const real = regularFile(explicit);

    return real === undefined ? [] : [{ path: real, source: "CLAUDE_BINARY" }];
  }
  const found: ClaudeCandidate[] = [];
  const add = (candidate: string, source: string): void => {
    const real = regularFile(candidate);
    if (real !== undefined && !found.some((existing) => existing.path === real)) {
      found.push({ path: real, source });
    }
  };
  for (const directory of (options.env["PATH"] ?? "").split(path.delimiter)) {
    if (directory !== "") {
      add(path.join(directory, "claude"), "PATH");
    }
  }
  const caskroom = options.caskroom ?? DEFAULT_CASKROOM;
  for (const version of newestFirst(entries(caskroom))) {
    add(path.join(caskroom, version, "claude"), "Homebrew cask");
  }
  const versions = path.join(options.home, ".local", "share", "claude", "versions");
  for (const version of newestFirst(entries(versions))) {
    add(path.join(versions, version), "~/.local/share/claude/versions");
  }

  return found;
}

/**
 * Reads the Claude Code version a graph's entry module declares as `VERSION:"x.y.z"`, falling back to the last version-like component of the executable's path.
 * @param modules - The embedded modules.
 * @param entryPointId - The index of the entry module.
 * @param executablePath - The executable's resolved path.
 * @returns The version, or `unknown` when neither source names one.
 */
export function claudeVersion(
  modules: readonly BunModule[],
  entryPointId: number,
  executablePath: string,
): string {
  const entry = modules[entryPointId];
  const declared =
    entry === undefined
      ? null
      : /\bVERSION:"(\d+\.\d+\.\d+)"/.exec(new TextDecoder().decode(entry.bytes));
  const fromPath = executablePath.split(path.sep).findLast((part) => VERSION.test(part));

  return declared?.[1] ?? fromPath ?? "unknown";
}
