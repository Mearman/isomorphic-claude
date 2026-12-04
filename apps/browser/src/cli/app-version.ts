import { execFileSync } from "node:child_process";
import path from "node:path";
import { appVersionSchema, type AppVersionInfo } from "../page/app-version.ts";

const DEFAULT_REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");

/** Options accepted by {@link resolveAppVersion}. */
export interface ResolveAppVersionOptions {
  /** Environment variables (such as `APP_VERSION` or `GITHUB_REPOSITORY`); defaults to `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  /** Working directory for git fallback commands; defaults to the repository root. */
  readonly cwd?: string;
  /** Clock provider for deterministic tests; defaults to `() => new Date()`. */
  readonly now?: () => Date;
  /** Git runner override for tests; defaults to `git` in `cwd`. */
  readonly git?: (args: readonly string[]) => string | null;
}

/** Returns trimmed non-empty string value from an environment variable, or `null`. */
function nonEmpty(value: string | undefined): string | null {
  if (value === undefined) return null;
  const trimmed = value.trim();

  return trimmed === "" ? null : trimmed;
}

/** Extracts `owner/repo` from a GitHub HTTPS or SSH remote URL, or returns `null`. */
export function parseGitHubRepo(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim();
  const match =
    /(?:github\.com(?:-[^:/]+)?[:/]|ssh:\/\/git@github\.com\/)([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/u.exec(
      trimmed,
    );

  return match?.[1] ?? null;
}

/** Runs `git` synchronously in `cwd` and returns trimmed stdout, or `null` when unavailable. */
function runGit(cwd: string, args: readonly string[]): string | null {
  try {
    const out = execFileSync("git", [...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();

    return out === "" ? null : out;
  } catch {
    return null;
  }
}

/** Resolves build and release metadata from environment variables (in CI) with git fallbacks for local builds. */
export function resolveAppVersion(
  options: Readonly<ResolveAppVersionOptions> = {},
): AppVersionInfo {
  const {
    env = process.env,
    cwd = DEFAULT_REPO_ROOT,
    now = () => new Date(),
    git = (args: readonly string[]) => runGit(cwd, args),
  } = options;

  const builtAt = nonEmpty(env["APP_BUILT_AT"]) ?? now().toISOString();
  const commit = nonEmpty(env["APP_COMMIT"]) ?? git(["rev-parse", "--short", "HEAD"]);
  const tag = nonEmpty(env["APP_TAG"]) ?? git(["describe", "--tags", "--abbrev=0"]);
  const explicitVersion = nonEmpty(env["APP_VERSION"]);
  let version: string;
  if (explicitVersion !== null) {
    version = explicitVersion;
  } else if (tag !== null) {
    const exactTag = git(["describe", "--tags", "--exact-match", "HEAD"]);
    version = exactTag === tag ? tag : commit !== null ? `${tag}+${commit}` : tag;
  } else {
    version = commit ?? "dev";
  }

  let releaseUrl = nonEmpty(env["APP_RELEASE_URL"]);
  if (releaseUrl === null && tag !== null) {
    const repo =
      nonEmpty(env["GITHUB_REPOSITORY"]) ??
      parseGitHubRepo(git(["remote", "get-url", "origin"]) ?? "");
    if (repo !== null) {
      releaseUrl = `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}`;
    }
  }

  const releasedAt =
    nonEmpty(env["APP_RELEASED_AT"]) ??
    (tag !== null ? (git(["log", "-1", "--format=%cI", tag]) ?? builtAt) : builtAt);

  return appVersionSchema.parse({
    version,
    tag,
    releaseUrl,
    releasedAt,
    commit,
    builtAt,
  });
}
