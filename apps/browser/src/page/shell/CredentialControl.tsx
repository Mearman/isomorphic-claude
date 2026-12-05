import type { ReactElement } from "react";
import { Text } from "@mantine/core";
import { Button } from "../controls/Button.tsx";
import { Choice } from "../controls/Choice.tsx";
import { Field } from "../controls/Field.tsx";
import type { CredentialTestResult } from "../credential-check.ts";
import {
  isSecretKind,
  type Credential,
  type CredentialKind,
  type SecretKind,
} from "claude-runtime/host/scenario.ts";

/** The properties of a {@link CredentialControl}. */
export interface CredentialControlProps {
  readonly credential: Credential;
  /** Called with the part a person changed. */
  readonly onChange: (patch: Partial<Credential>) => void;
  /** Whether an instant credential test is currently running. */
  readonly testing?: boolean;
  /** Latest instant credential test result, shown beside the control. */
  readonly testResult?: CredentialTestResult | null;
  /** Runs the instant credential test without loading the Claude Code bundle. */
  readonly onTest?: () => void;
}

/** The kinds a person can pick, gateway first. */
const KINDS: readonly CredentialKind[] = ["gateway", "apiKey", "oauthToken", "authToken", "signIn"];

/** The label of the field each kind's secret is typed into. */
const SECRET_LABELS: Readonly<Record<SecretKind, string>> = {
  apiKey: "api key",
  oauthToken: "oauth token",
  authToken: "auth token",
};

const SECRET_SIZE = 22;

/** What a run authenticates with: the loopback gateway; the person's own Anthropic API key, `claude setup-token` token or bearer token, masked, kept in page memory only and cleared by a reload; or Claude Code's own sign-in, which takes no secret here. */
export function CredentialControl({
  credential,
  onChange,
  testing = false,
  testResult = null,
  onTest,
}: CredentialControlProps): ReactElement {
  const resultColor =
    testResult?.kind === "ok"
      ? "var(--mantine-color-success)"
      : testResult?.kind === "error"
        ? "var(--mantine-color-error)"
        : "dimmed";

  return (
    <>
      <Choice
        label="auth"
        triggerId="credential-kind"
        values={KINDS}
        value={credential.kind}
        onChange={(kind) => {
          onChange({ kind });
        }}
      />
      {!isSecretKind(credential.kind) ? null : (
        <Field
          label={SECRET_LABELS[credential.kind]}
          inputId="credential"
          size={SECRET_SIZE}
          type="password"
          autoComplete="off"
          value={credential.value}
          onChange={(value) => {
            onChange({ value });
          }}
        />
      )}
      {onTest === undefined ? null : (
        <Button id="test-credential" size="xs" variant="plain" disabled={testing} onClick={onTest}>
          {testing ? "Testing..." : "Test"}
        </Button>
      )}
      {testResult === null ? null : (
        <Text id="credential-test-result" role="status" span size="xs" c={resultColor}>
          {testResult.detail === undefined
            ? testResult.summary
            : `${testResult.summary} (${testResult.detail})`}
        </Text>
      )}
    </>
  );
}
