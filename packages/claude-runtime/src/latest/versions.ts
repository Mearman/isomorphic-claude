import { z } from "zod";
import rawVersions from "../../claude-versions.json" with { type: "json" };

const SEMVER_EXACT = /^(\d+)\.(\d+)\.(\d+)$/u;
const SEMVER_LEADING = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/u;
const DECIMAL_RADIX = 10;
const PART_COUNT = 3;

/** Schema validating `claude-versions.json`. */
export const claudeVersionsSchema = z.object({
  minTested: z.string().regex(SEMVER_EXACT),
  latestTested: z.string().regex(SEMVER_EXACT),
  knownBroken: z.record(z.string(), z.string()),
});

/** Verified compatibility bounds and known-broken versions for Claude Code releases. */
export type ClaudeVersionsManifest = Readonly<z.infer<typeof claudeVersionsSchema>>;

/** Single source of truth for tested Claude Code releases read by CI, E2E suites, and the browser UI. */
export const CLAUDE_VERSIONS: ClaudeVersionsManifest = claudeVersionsSchema.parse(rawVersions);

/** Parses leading `major.minor.patch` digits from a version string, returning `null` for dist-tags or non-semver names. */
export function parseSemver(version: string): readonly [number, number, number] | null {
  const match = SEMVER_LEADING.exec(version.trim());
  if (match === null) return null;
  const [, majorText, minorText, patchText] = match;
  if (majorText === undefined || minorText === undefined || patchText === undefined) return null;

  return [
    Number.parseInt(majorText, DECIMAL_RADIX),
    Number.parseInt(minorText, DECIMAL_RADIX),
    Number.parseInt(patchText, DECIMAL_RADIX),
  ];
}

/** Compares two semver strings (`-1`, `0`, or `1`), returning `0` when either is not semver. */
export function compareSemver(left: string, right: string): number {
  const parsedLeft = parseSemver(left);
  const parsedRight = parseSemver(right);
  if (parsedLeft === null || parsedRight === null) return 0;
  for (let index = 0; index < PART_COUNT; index += 1) {
    const a = parsedLeft[index] ?? 0;
    const b = parsedRight[index] ?? 0;
    if (a < b) return -1;
    if (a > b) return 1;
  }

  return 0;
}

/** Whether `version` lies within inclusive `[since, until]` semver bounds; non-semver tags are never filtered out. */
export function isSemverInRange(
  version: string,
  bounds: Readonly<{ readonly since?: string; readonly until?: string }>,
): boolean {
  if (parseSemver(version) === null) return true;
  if (bounds.since !== undefined && compareSemver(version, bounds.since) < 0) return false;
  if (bounds.until !== undefined && compareSemver(version, bounds.until) > 0) return false;

  return true;
}

/** Compatibility classification of a chosen Claude Code version string against `manifest`. */
export type VersionStatus =
  "verified" | "untested-newer" | "untested-older" | "known-broken" | "tag";

/** Compatibility verdict and optional reason for a chosen version. */
export interface VersionCompatibility {
  readonly status: VersionStatus;
  readonly reason?: string;
}

/** Classifies a chosen Claude Code version or dist-tag against `manifest`. */
export function classifyClaudeVersion(
  version: string,
  manifest: Readonly<ClaudeVersionsManifest> = CLAUDE_VERSIONS,
): VersionCompatibility {
  const brokenReason = Object.hasOwn(manifest.knownBroken, version)
    ? manifest.knownBroken[version]
    : undefined;
  if (brokenReason !== undefined) return { status: "known-broken", reason: brokenReason };
  if (parseSemver(version) === null) return { status: "tag" };
  if (compareSemver(version, manifest.latestTested) > 0) return { status: "untested-newer" };
  if (compareSemver(version, manifest.minTested) < 0) return { status: "untested-older" };

  return { status: "verified" };
}

/** Short human-readable compatibility line shown next to the version picker. */
export function describeVersionCompatibility(
  version: string,
  manifest: Readonly<ClaudeVersionsManifest> = CLAUDE_VERSIONS,
): string {
  const compat = classifyClaudeVersion(version, manifest);
  switch (compat.status) {
    case "verified":
      return `verified (tested ${manifest.minTested} to ${manifest.latestTested})`;
    case "tag":
      return `tracks unverified ${version} tag (latest verified is ${manifest.latestTested})`;
    case "untested-newer":
      return `untested newer release (latest verified is ${manifest.latestTested})`;
    case "untested-older":
      return `older than tested minimum ${manifest.minTested}`;
    case "known-broken": {
      const detail =
        compat.reason !== undefined && compat.reason !== "" ? `: ${compat.reason}` : "";

      return `known incompatible${detail} (latest verified is ${manifest.latestTested})`;
    }
    default:
      return compat.status satisfies never;
  }
}
