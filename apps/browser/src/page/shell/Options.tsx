import type { ReactElement } from "react";
import { Group, Paper, Text } from "@mantine/core";
import { Field, TextAreaField } from "../controls/Field.tsx";
import type { CredentialTestResult } from "../credential-check.ts";
import { CredentialControl } from "./CredentialControl.tsx";
import { MachineControl } from "./MachineControl.tsx";
import type { MachineChoice } from "claude-runtime/host/machine.ts";
import type { ListedRelease } from "claude-runtime/latest/registry.ts";
import { VersionControl } from "./VersionControl.tsx";
import type {
  Credential,
  CodeChoice,
  Options as OptionValues,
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
  /** Whether the page's origin hosts the local server's `/relay` and `/gw` endpoints; defaults to true. */
  readonly hasRelay?: boolean;
}

const GATEWAY_SIZE = 6;
const MODEL_SIZE = 14;
const EFFORT_SIZE = 7;
const LIMIT_SIZE = 3;
const FLAGS_SIZE = 24;
/** Minimum width in pixels for the environment variable textarea so it wraps cleanly onto a new line when crowded. */
const ENV_MIN_WIDTH = 140;

/** The gateway port, model, effort, time limit, extra flags and extra environment variables of the next message, as the person typed them, the machine its tools work on, and the version control. */
export function Options({
  options,
  onChange,
  credential,
  machine,
  code,
  hasRelay = true,
}: OptionsProps): ReactElement {
  const remote = machine?.settings.kind === "remote";

  return (
    <Paper withBorder radius="md" p="xs">
      <Group gap="sm" align="center" wrap="wrap">
        {credential === undefined ? null : (
          <CredentialControl
            credential={credential.settings}
            onChange={credential.onChange}
            {...(credential.testing === undefined ? {} : { testing: credential.testing })}
            {...(credential.testResult === undefined ? {} : { testResult: credential.testResult })}
            {...(credential.onTest === undefined ? {} : { onTest: credential.onTest })}
          />
        )}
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
        <Field
          label="model"
          inputId="model"
          size={MODEL_SIZE}
          value={options.model}
          onChange={(value) => {
            onChange("model", value);
          }}
        />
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
        <TextAreaField
          aria-label="extra environment variables, one NAME=value per line"
          inputId="env"
          placeholder="NAME=value"
          size="xs"
          miw={ENV_MIN_WIDTH}
          value={options.env}
          onChange={(value) => {
            onChange("env", value);
          }}
        />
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
        {code === undefined ? null : (
          <VersionControl
            code={code.settings}
            releases={code.releases}
            {...(code.error === undefined ? {} : { error: code.error })}
            onChange={code.onChange}
          />
        )}
        <Text id="machine-note" span size="xs" c="dimmed">
          {remote
            ? "The tools run on the sandbox agent's machine: its own files, shell, git and programs, not the files on the right."
            : machine?.settings.kind === "local"
              ? "No real shell, git, node or network: the CLI reads and edits your chosen local directory at /work."
              : "No real shell, git, node or network: the CLI sees only the files on the right."}{" "}
          Each message is a new process that resumes the conversation.
          {hasRelay
            ? ""
            : credential?.settings.kind === "signIn"
              ? " Static hosting: requests go directly from this browser, and Anthropic's OAuth endpoints disallow cross-origin requests; /login and claude auth login require the local page server."
              : " Static hosting: requests to Anthropic go directly from this browser with your API key."}
        </Text>
      </Group>
    </Paper>
  );
}
