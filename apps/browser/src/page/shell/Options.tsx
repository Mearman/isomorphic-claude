import type { ReactElement } from "react";
import { Field } from "../controls/Field.tsx";
import * as styles from "./options.css.ts";
import { CredentialControl } from "./CredentialControl.tsx";
import { LatestControl } from "./LatestControl.tsx";
import type {
  Credential,
  LatestSettings,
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
  };
  /** The Latest control; without it the row has none, as on a page that cannot load the newest Claude Code. */
  readonly latest?: {
    readonly settings: LatestSettings;
    readonly onChange: (patch: Partial<LatestSettings>) => void;
  };
}

const GATEWAY_SIZE = 6;
const MODEL_SIZE = 14;
const EFFORT_SIZE = 7;
const LIMIT_SIZE = 3;

/** The gateway port, model, effort and time limit of the next message, as the person typed them, and the Latest control. */
export function Options({ options, onChange, credential, latest }: OptionsProps): ReactElement {
  return (
    <div className={styles.options}>
      {credential === undefined ? null : (
        <CredentialControl credential={credential.settings} onChange={credential.onChange} />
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
      {latest === undefined ? null : (
        <LatestControl latest={latest.settings} onChange={latest.onChange} />
      )}
      <span>
        No real shell, git, node or network: the CLI sees only the files on the right. Each message
        is a new process that resumes the conversation.
      </span>
    </div>
  );
}
