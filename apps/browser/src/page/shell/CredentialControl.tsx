import type { ReactElement } from "react";
import { Choice } from "../controls/Choice.tsx";
import { Field } from "../controls/Field.tsx";
import type { Credential, CredentialKind } from "claude-runtime/host/scenario.ts";

/** The properties of a {@link CredentialControl}. */
export interface CredentialControlProps {
  readonly credential: Credential;
  /** Called with the part a person changed. */
  readonly onChange: (patch: Partial<Credential>) => void;
}

/** The kinds a person can pick, gateway first. */
const KINDS: readonly CredentialKind[] = ["gateway", "apiKey", "oauthToken"];

const SECRET_SIZE = 22;

/** What a run authenticates with: the loopback gateway, or the person's own Anthropic API key or `claude setup-token` token. The secret is masked, kept in page memory only and cleared by a reload. */
export function CredentialControl({ credential, onChange }: CredentialControlProps): ReactElement {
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
      {credential.kind === "gateway" ? null : (
        <Field
          label={credential.kind === "apiKey" ? "api key" : "oauth token"}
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
    </>
  );
}
