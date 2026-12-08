import { useState, type ReactElement, type ReactNode } from "react";
import { Badge, Box, Collapse, Group, Paper, Stack, Text } from "@mantine/core";
import { Button } from "../controls/Button.tsx";
import { Field, TextAreaField } from "../controls/Field.tsx";
import type { CredentialTestResult } from "../credential-check.ts";
import { CredentialControl } from "./CredentialControl.tsx";
import { MachineControl } from "./MachineControl.tsx";
import type { MachineChoice } from "claude-runtime/host/machine.ts";
import type { ListedRelease } from "claude-runtime/latest/registry.ts";
import {
  VersionAdvancedControls,
  VersionControl,
  type OpfsCacheBadgeSummary,
} from "./VersionControl.tsx";
import {
  DEFAULT_EFFORT,
  DEFAULT_MINUTES,
  type Credential,
  type CodeChoice,
  type Options as OptionValues,
} from "claude-runtime/host/scenario.ts";

/** The properties of an {@link Options} row. */
export interface OptionsProps {
  readonly options: OptionValues;
  readonly onChange: (key: keyof OptionValues, value: string) => void;
  /** The credential control; without it the row has none and a run always uses the gateway. */
  readonly credential?: {
    readonly settings: Credential;
    readonly onChange: (patch: Partial<Credential>) => void;
    readonly testing?: boolean;
    readonly testResult?: CredentialTestResult | null;
    readonly onTest?: () => void;
  };
  /** The machine control; without it the row has none and a run's tools always work on the machine in memory. */
  readonly machine?: {
    readonly settings: MachineChoice;
    readonly onChange: (patch: Partial<MachineChoice>) => void;
    readonly hasLocalDirectory?: boolean;
    readonly localPermission?: "none" | "granted" | "prompt" | "denied";
    readonly onChooseDirectory?: () => void;
    readonly onGrantDirectory?: () => void;
  };
  /** The version control; without it the row has none and the page's own choice stands. */
  readonly code?: {
    readonly settings: CodeChoice;
    /** The releases the registry lists, newest first. */
    readonly releases: readonly ListedRelease[];
    /** Why the registry's releases could not be listed, when they could not. */
    readonly error?: string;
    readonly onChange: (patch: Partial<CodeChoice>) => void;
  };
  /** Whether the page's origin hosts `/relay` endpoints; defaults to true. */
  readonly hasRelay?: boolean;
  /** Whether the page's origin also hosts `/gw` loopback gateways; defaults to `hasRelay`. */
  readonly hasGateway?: boolean;
  /** Custom relay URL override rendered in the advanced panel when provided or editable. */
  readonly relayUrl?: string;
  /** Called when the person edits the custom relay URL. */
  readonly onRelayUrlChange?: (value: string) => void;
  /** Extra toggle controls placed inside the collapsible advanced options panel. */
  readonly advancedToggles?: ReactNode;
  /** OPFS cache status and clear handler forwarded to {@link VersionControl}. */
  readonly cache?: {
    readonly summary: OpfsCacheBadgeSummary | null;
    readonly clearing?: boolean;
    readonly onClear?: () => void;
  };
}

const GATEWAY_SIZE = 6;
const MODEL_SIZE = 14;
const EFFORT_SIZE = 7;
const LIMIT_SIZE = 3;
const FLAGS_SIZE = 24;
const RELAY_URL_SIZE = 24;
/** Minimum width in pixels for the environment variable textarea so it wraps cleanly onto a new line when crowded. */
const ENV_MIN_WIDTH = 140;
/** Flex grow factor for the environment variable textarea wrapper. */
const ENV_FLEX = 1;
const MODEL_PRESETS: readonly string[] = [
  "sonnet",
  "haiku",
  "opus",
  "claude-sonnet-4-6",
  "claude-opus-4-6",
  "claude-haiku-4-5-20251001",
];
const DEFAULT_LIMIT = String(DEFAULT_MINUTES);

/** Counts how many collapsible advanced settings currently differ from their defaults. */
function countNonDefaultAdvanced({
  options,
  relayUrl,
}: Readonly<{ options: OptionValues; relayUrl: string | undefined }>): number {
  return [
    options.effort !== DEFAULT_EFFORT,
    options.limit !== DEFAULT_LIMIT,
    options.flags !== "",
    options.env !== "",
    (relayUrl ?? "") !== "",
  ].filter(Boolean).length;
}

/** Builds the descriptive machine and hosting constraint note shown inside the advanced panel. */
function describeMachineNote({
  machine,
  credential,
  hasRelay,
  hasGateway,
}: Readonly<{
  machine: OptionsProps["machine"];
  credential: OptionsProps["credential"];
  hasRelay: boolean;
  hasGateway: boolean;
}>): string {
  const kind = machine?.settings.kind;
  const workspaceNote =
    kind === "remote"
      ? "The tools run on the sandbox agent's machine: its own files, shell, git and programs, not the files on the right."
      : kind === "local"
        ? "No real shell, git, node or network: the CLI reads and edits your chosen local directory at /work."
        : "No real shell, git, node or network: the CLI sees only the files on the right.";
  let hostingNote = "";
  if (hasRelay && !hasGateway) {
    hostingNote =
      " Hosted Anthropic relay: requests to Anthropic go through this site's same-origin /relay endpoint; local loopback gateways require the local page server or a custom relay URL.";
  } else if (!hasRelay) {
    hostingNote =
      credential?.settings.kind === "signIn"
        ? " Static hosting: requests go directly from this browser, and Anthropic's OAuth endpoints disallow cross-origin requests; /login and claude auth login require the local page server."
        : " Static hosting: requests to Anthropic go directly from this browser with your API key.";
  }

  return `${workspaceNote} Each message is a new process that resumes the conversation.${hostingNote}`;
}

/** Collapsible advanced settings panel containing effort, limit, flags, env, relay URL, registry/platform, extra toggles and machine note. */
function AdvancedOptionsPanel({
  expanded,
  options,
  onChange,
  relayUrl,
  onRelayUrlChange,
  code,
  advancedToggles,
  machineNote,
}: Readonly<{
  expanded: boolean;
  options: OptionValues;
  onChange: (key: keyof OptionValues, value: string) => void;
  relayUrl: string | undefined;
  onRelayUrlChange: ((value: string) => void) | undefined;
  code: OptionsProps["code"];
  advancedToggles: ReactNode;
  machineNote: string;
}>): ReactElement {
  return (
    <Collapse
      id="advanced-options"
      expanded={expanded}
      keepMounted
      keepMountedMode="display-none"
      transitionDuration={0}
    >
      <Stack gap="xs" pt="xs">
        <Group gap="sm" align="center" wrap="wrap">
          <Field
            label="effort"
            inputId="effort"
            size={EFFORT_SIZE}
            value={options.effort}
            onChange={(value) => {
              onChange("effort", value);
            }}
          />
          <Field
            label="limit (min)"
            inputId="limit"
            size={LIMIT_SIZE}
            inputMode="numeric"
            value={options.limit}
            onChange={(value) => {
              onChange("limit", value);
            }}
          />
          <Field
            label="extra flags"
            inputId="flags"
            size={FLAGS_SIZE}
            placeholder="--max-turns 3"
            value={options.flags}
            onChange={(value) => {
              onChange("flags", value);
            }}
          />
          <Box miw={ENV_MIN_WIDTH} flex={ENV_FLEX}>
            <TextAreaField
              aria-label="extra environment variables, one NAME=value per line"
              inputId="env"
              placeholder="NAME=value"
              size="xs"
              value={options.env}
              onChange={(value) => {
                onChange("env", value);
              }}
            />
          </Box>
          {onRelayUrlChange === undefined && relayUrl === undefined ? null : (
            <Field
              label="relay url"
              inputId="relay-url"
              size={RELAY_URL_SIZE}
              placeholder="https://relay.example"
              value={relayUrl ?? ""}
              onChange={(value) => {
                onRelayUrlChange?.(value);
              }}
            />
          )}
          {code === undefined ? null : (
            <VersionAdvancedControls
              code={code.settings}
              {...(code.error === undefined ? {} : { error: code.error })}
              onChange={code.onChange}
            />
          )}
          {advancedToggles}
        </Group>
        <Text id="machine-note" span size="xs" c="dimmed">
          {machineNote}
        </Text>
      </Stack>
    </Collapse>
  );
}

/** The credential, gateway port, model, version, machine and collapsible advanced controls of the next message. */
export function Options({
  options,
  onChange,
  credential,
  machine,
  code,
  hasRelay = true,
  hasGateway = hasRelay,
  relayUrl,
  onRelayUrlChange,
  advancedToggles,
  cache,
}: OptionsProps): ReactElement {
  const nonDefaultCount = countNonDefaultAdvanced({ options, relayUrl });
  const [advancedOpen, setAdvancedOpen] = useState(() => nonDefaultCount > 0);
  const showGateway = credential === undefined || credential.settings.kind === "gateway";
  const machineNote = describeMachineNote({ machine, credential, hasRelay, hasGateway });

  return (
    <Paper withBorder radius="md" p="xs">
      <Stack gap="xs">
        <Group gap="sm" align="center" wrap="wrap">
          {credential === undefined ? null : (
            <CredentialControl
              credential={credential.settings}
              onChange={credential.onChange}
              hasRelay={hasRelay}
              hasGateway={hasGateway}
              {...(credential.testing === undefined ? {} : { testing: credential.testing })}
              {...(credential.testResult === undefined
                ? {}
                : { testResult: credential.testResult })}
              {...(credential.onTest === undefined ? {} : { onTest: credential.onTest })}
            />
          )}
          {showGateway ? (
            <Field
              label="gateway port"
              inputId="gateway"
              size={GATEWAY_SIZE}
              inputMode="numeric"
              value={options.gateway}
              onChange={(value) => {
                onChange("gateway", value);
              }}
            />
          ) : null}
          <Field
            label="model"
            inputId="model"
            list="model-presets"
            size={MODEL_SIZE}
            value={options.model}
            onChange={(value) => {
              onChange("model", value);
            }}
          />
          <datalist id="model-presets">
            {MODEL_PRESETS.map((preset) => (
              <option key={preset} value={preset} />
            ))}
          </datalist>
          {code === undefined ? null : (
            <VersionControl
              code={code.settings}
              releases={code.releases}
              {...(code.error === undefined ? {} : { error: code.error })}
              onChange={code.onChange}
              showAdvanced={false}
              {...(cache === undefined
                ? {}
                : {
                    cacheSummary: cache.summary,
                    ...(cache.clearing === undefined ? {} : { clearingCache: cache.clearing }),
                    ...(cache.onClear === undefined ? {} : { onClearCache: cache.onClear }),
                  })}
            />
          )}
          {machine === undefined ? null : (
            <MachineControl
              machine={machine.settings}
              onChange={machine.onChange}
              {...(machine.hasLocalDirectory === undefined
                ? {}
                : { hasLocalDirectory: machine.hasLocalDirectory })}
              {...(machine.localPermission === undefined
                ? {}
                : { localPermission: machine.localPermission })}
              {...(machine.onChooseDirectory === undefined
                ? {}
                : { onChooseDirectory: machine.onChooseDirectory })}
              {...(machine.onGrantDirectory === undefined
                ? {}
                : { onGrantDirectory: machine.onGrantDirectory })}
            />
          )}
          <Button
            id="toggle-advanced"
            size="xs"
            variant="plain"
            aria-expanded={advancedOpen}
            aria-controls="advanced-options"
            {...(nonDefaultCount === 0
              ? {}
              : {
                  rightSection: (
                    <Badge size="xs" variant="light" color="terracotta" circle>
                      {nonDefaultCount}
                    </Badge>
                  ),
                })}
            onClick={() => {
              setAdvancedOpen((open) => !open);
            }}
          >
            Advanced
          </Button>
        </Group>
        <AdvancedOptionsPanel
          expanded={advancedOpen}
          options={options}
          onChange={onChange}
          relayUrl={relayUrl}
          onRelayUrlChange={onRelayUrlChange}
          code={code}
          advancedToggles={advancedToggles}
          machineNote={machineNote}
        />
      </Stack>
    </Paper>
  );
}
