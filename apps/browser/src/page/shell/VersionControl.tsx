import type { ReactElement } from "react";
import { Badge, Text, type MantineColor } from "@mantine/core";
import { DEFAULT_VERSION_TAG, PLATFORMS } from "claude-runtime/latest/registry.ts";
import type { ListedRelease } from "claude-runtime/latest/registry.ts";
import {
  classifyClaudeVersion,
  describeVersionCompatibility,
  type VersionStatus,
} from "claude-runtime/latest/versions.ts";
import { Button } from "../controls/Button.tsx";
import { Choice } from "../controls/Choice.tsx";
import { Field } from "../controls/Field.tsx";
import type { CodeChoice } from "claude-runtime/host/scenario.ts";

/** Summary of cached bundles and downloaded executables stored in OPFS. */
export interface OpfsCacheBadgeSummary {
  readonly totalBytes: number;
  readonly downloadCount: number;
  readonly bundleCount: number;
}

/** The properties of {@link VersionAdvancedControls}. */
export interface VersionAdvancedControlsProps {
  readonly code: CodeChoice;
  /** Why the registry's releases could not be listed, when they could not. */
  readonly error?: string;
  /** Called with the setting a person changed. */
  readonly onChange: (patch: Partial<CodeChoice>) => void;
}

/** The properties of a {@link VersionControl}. */
export interface VersionControlProps {
  readonly code: CodeChoice;
  /** The releases the registry lists for the platform, newest first; empty until it has answered. */
  readonly releases: readonly ListedRelease[];
  /** Why the registry's releases could not be listed, when they could not. */
  readonly error?: string;
  /** Called with the setting a person changed. */
  readonly onChange: (patch: Partial<CodeChoice>) => void;
  /** Whether registry, error and platform controls render inline; defaults to true. */
  readonly showAdvanced?: boolean;
  /** Summary of cached OPFS downloads and bundles, or null when unavailable or loading. */
  readonly cacheSummary?: OpfsCacheBadgeSummary | null;
  /** Whether clearing the OPFS cache is currently in flight. */
  readonly clearingCache?: boolean;
  /** Clears cached OPFS downloads and bundles. */
  readonly onClearCache?: () => void;
}

const REGISTRY_SIZE = 26;
/** Regular font weight for the monospace compatibility badge. */
const COMPAT_WEIGHT = 400;
const BYTES_PER_KILOBYTE = 1_000;
const BYTES_PER_MEGABYTE = 1_000_000;
const MIN_MEGABYTE_BYTES = 100_000;
const MEGABYTE_DIGITS = 1;

/** Mantine semantic palette colour for each Claude Code version compatibility status. */
const COMPAT_COLORS: Readonly<Record<VersionStatus, MantineColor>> = {
  verified: "gray",
  tag: "terracotta",
  "untested-newer": "terracotta",
  "untested-older": "terracotta",
  "known-broken": "red",
};

/** Formats the OPFS cache summary into a compact indicator label. */
function formatCacheLabel(summary: OpfsCacheBadgeSummary | null): string {
  if (summary === null) return "Cache";
  if (summary.totalBytes === 0) return "Cache: empty";
  if (summary.totalBytes < MIN_MEGABYTE_BYTES) {
    const kilobytes = Math.max(1, Math.round(summary.totalBytes / BYTES_PER_KILOBYTE));

    return `Cache: ${String(kilobytes)} KB`;
  }

  return `Cache: ${(summary.totalBytes / BYTES_PER_MEGABYTE).toFixed(MEGABYTE_DIGITS)} MB`;
}

/** The versions to choose from: the newest release's tag first, then every listed version, and the chosen one when the registry has not listed it. */
export function versionChoices(code: CodeChoice, releases: readonly ListedRelease[]): string[] {
  const listed = releases.map((release) => release.version);
  const choices = [DEFAULT_VERSION_TAG, ...listed];

  return choices.includes(code.version) ? choices : [...choices, code.version];
}

/** Advanced Claude Code source controls: the npm registry URL, any release-listing error, and the target platform package. */
export function VersionAdvancedControls({
  code,
  error,
  onChange,
}: VersionAdvancedControlsProps): ReactElement {
  return (
    <>
      <Field
        label="registry"
        inputId="registry"
        size={REGISTRY_SIZE}
        value={code.registry}
        onChange={(registry) => {
          onChange({ registry });
        }}
      />
      {error === undefined ? null : (
        <Text id="releases-error" span role="status" size="xs" c="var(--mantine-color-error)">
          could not list releases: {error}
        </Text>
      )}
      <Choice
        label="platform"
        triggerId="platform"
        values={PLATFORMS}
        value={code.platform}
        onChange={(platform) => {
          onChange({ platform });
        }}
      />
    </>
  );
}

/** Which Claude Code version runs: picked from the registry's releases, with optional OPFS cache controls and, when enabled, the registry and platform controls. */
export function VersionControl({
  code,
  releases,
  error,
  onChange,
  showAdvanced = true,
  cacheSummary = null,
  clearingCache = false,
  onClearCache,
}: VersionControlProps): ReactElement {
  const compatibility = classifyClaudeVersion(code.version);
  const showCache = cacheSummary !== null || onClearCache !== undefined;

  return (
    <>
      <Choice
        label="version"
        triggerId="version"
        values={versionChoices(code, releases)}
        value={code.version}
        onChange={(version) => {
          onChange({ version });
        }}
      />
      <Badge
        id="version-compat"
        data-compat={compatibility.status}
        size="sm"
        variant="light"
        color={COMPAT_COLORS[compatibility.status]}
        radius="sm"
        ff="monospace"
        tt="none"
        fw={COMPAT_WEIGHT}
      >
        {describeVersionCompatibility(code.version)}
      </Badge>
      {showCache ? (
        <>
          <Badge
            id="version-cache"
            size="sm"
            variant="default"
            radius="sm"
            ff="monospace"
            tt="none"
            fw={COMPAT_WEIGHT}
            {...(cacheSummary === null
              ? {}
              : {
                  "data-downloads": cacheSummary.downloadCount,
                  "data-bundles": cacheSummary.bundleCount,
                })}
          >
            {formatCacheLabel(cacheSummary)}
          </Badge>
          <Button
            id="clear-cache"
            size="xs"
            variant="plain"
            disabled={clearingCache || cacheSummary?.totalBytes === 0}
            {...(onClearCache === undefined ? {} : { onClick: onClearCache })}
          >
            Clear cache
          </Button>
        </>
      ) : null}
      {showAdvanced ? (
        <VersionAdvancedControls
          code={code}
          {...(error === undefined ? {} : { error })}
          onChange={onChange}
        />
      ) : null}
    </>
  );
}
