import type { ReactElement } from "react";
import { Choice } from "../controls/Choice.tsx";
import { Field } from "../controls/Field.tsx";
import {
  STORAGE_KINDS,
  storageOf,
  type MachineChoice,
  type MachineKind,
} from "claude-runtime/host/machine.ts";

/** The properties of a {@link MachineControl}. */
export interface MachineControlProps {
  readonly machine: MachineChoice;
  /** Called with the part a person changed. */
  readonly onChange: (patch: Partial<MachineChoice>) => void;
}

/** The kinds a person can pick, the in-memory machine first. */
const KINDS: readonly MachineKind[] = ["memory", "remote"];

const PORT_SIZE = 6;
const TOKEN_SIZE = 22;

/** Which machine a run's tools work on: the in-memory one in the page (backed by IndexedDB or OPFS), or a sandbox agent on this machine named by its loopback port and token. The token is masked, kept in page memory only and cleared by a reload. */
export function MachineControl({ machine, onChange }: MachineControlProps): ReactElement {
  return (
    <>
      <Choice
        label="machine"
        triggerId="machine-kind"
        values={KINDS}
        value={machine.kind}
        onChange={(kind) => {
          onChange({ kind });
        }}
      />
      {machine.kind === "memory" ? (
        <Choice
          label="storage"
          triggerId="machine-storage"
          values={STORAGE_KINDS}
          value={storageOf(machine)}
          onChange={(storage) => {
            onChange({ storage });
          }}
        />
      ) : (
        <>
          <Field
            label="agent port"
            inputId="machine-port"
            size={PORT_SIZE}
            inputMode="numeric"
            value={machine.port}
            onChange={(port) => {
              onChange({ port });
            }}
          />
          <Field
            label="agent token"
            inputId="machine-token"
            size={TOKEN_SIZE}
            type="password"
            autoComplete="off"
            value={machine.token}
            onChange={(token) => {
              onChange({ token });
            }}
          />
        </>
      )}
    </>
  );
}
