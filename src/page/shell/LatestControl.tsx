import type { ReactElement } from "react";
import { PLATFORMS } from "isomorphic-claude-code/latest/registry.ts";
import { Choice } from "../controls/Choice.tsx";
import { Field } from "../controls/Field.tsx";
import { Toggle } from "../controls/Toggle.tsx";
import type { LatestSettings } from "isomorphic-claude-code/host/scenario.ts";

/** The properties of a {@link LatestControl}. */
export interface LatestControlProps {
  readonly latest: LatestSettings;
  /** Called with the setting a person changed. */
  readonly onChange: (patch: Partial<LatestSettings>) => void;
}

const REGISTRY_SIZE = 26;

/** The opt-in to the newest Claude Code: off by default, because its download is large, with the registry to read it from and the platform package to take its code from. */
export function LatestControl({ latest, onChange }: LatestControlProps): ReactElement {
  return (
    <>
      <Toggle
        id="latest"
        isSelected={latest.enabled}
        onChange={(enabled) => {
          onChange({ enabled });
        }}
      >
        Latest
      </Toggle>
      <Field
        label="registry"
        inputId="registry"
        size={REGISTRY_SIZE}
        value={latest.registry}
        onChange={(registry) => {
          onChange({ registry });
        }}
      />
      <Choice
        label="platform"
        triggerId="platform"
        values={PLATFORMS}
        value={latest.platform}
        onChange={(platform) => {
          onChange({ platform });
        }}
      />
    </>
  );
}
