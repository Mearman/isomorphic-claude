import type { ReactElement } from "react";
import { Badge, Text, type MantineColor } from "@mantine/core";
import { DEFAULT_VERSION_TAG, PLATFORMS } from "claude-runtime/latest/registry.ts";
import type { ListedRelease } from "claude-runtime/latest/registry.ts";
import {
  classifyClaudeVersion,
  describeVersionCompatibility,
  type VersionStatus,
} from "claude-runtime/latest/versions.ts";
import { Choice } from "../controls/Choice.tsx";
import { Field } from "../controls/Field.tsx";
import type { CodeChoice } from "claude-runtime/host/scenario.ts";

/** The properties of a {@link VersionControl}. */
export interface VersionControlProps {
  readonly code: CodeChoice;
  /** The releases the registry lists for the platform, newest first; empty until it has answered. */
  readonly releases: readonly ListedRelease[];
  /** Why the registry's releases could not be listed, when they could not. */
  readonly error?: string;
  /** Called with the setting a person changed. */
  readonly onChange: (patch: Partial<CodeChoice>) => void;
}

const REGISTRY_SIZE = 26;
/** Regular font weight for the monospace compatibility badge. */
const COMPAT_WEIGHT = 400;

/** Mantine semantic palette colour for each Claude Code version compatibility status. */
const COMPAT_COLORS: Readonly<Record<VersionStatus, MantineColor>> = {
  verified: "gray",
  tag: "terracotta",
  "untested-newer": "terracotta",
  "untested-older": "terracotta",
  "known-broken": "red",
};

/** The versions to choose from: the newest release's tag first, then every listed version, and the chosen one when the registry has not listed it. */
export function versionChoices(code: CodeChoice, releases: readonly ListedRelease[]): string[] {
  const listed = releases.map((release) => release.version);
  const choices = [DEFAULT_VERSION_TAG, ...listed];

  return choices.includes(code.version) ? choices : [...choices, code.version];
}

/** Which Claude Code version runs: picked from the registry's releases, with the registry to read them from and the platform package to take the code from. */
export function VersionControl({
  code,
  releases,
  error,
  onChange,
}: VersionControlProps): ReactElement {
  const compatibility = classifyClaudeVersion(code.version);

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
