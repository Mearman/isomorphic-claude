import type { ReactElement } from "react";
import { supportsDirectoryPicker } from "provider-fsa/fsa-handles.ts";
import { Button } from "../controls/Button.tsx";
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
  /** Whether the browser offers `window.showDirectoryPicker`; defaults to runtime detection so unsupported browsers keep `"local"` hidden. */
  readonly hasLocalDirectory?: boolean;
  /** Permission state of a persisted directory handle (`"prompt"` prompts on click). */
  readonly localPermission?: "none" | "granted" | "prompt" | "denied";
  /** Invoked when a person chooses or changes the local directory. */
  readonly onChooseDirectory?: () => void;
  /** Invoked when a person re-authorises a previously saved handle. */
  readonly onGrantDirectory?: () => void;
}

const BROWSER_KINDS: readonly MachineKind[] = ["memory", "remote"];
const LOCAL_KINDS: readonly MachineKind[] = ["memory", "local", "remote"];

const PORT_SIZE = 6;
const TOKEN_SIZE = 22;

/** Which machine a run's tools work on: the in-memory one in the page (backed by IndexedDB or OPFS), a chosen local directory on disk in Chromium, or a sandbox agent on this machine named by its loopback port and token. */
export function MachineControl({
  machine,
  onChange,
  hasLocalDirectory = supportsDirectoryPicker(),
  localPermission = "none",
  onChooseDirectory,
  onGrantDirectory,
}: MachineControlProps): ReactElement {
  const kinds = hasLocalDirectory ? LOCAL_KINDS : BROWSER_KINDS;

  return (
    <>
      <Choice
        label="machine"
        triggerId="machine-kind"
        values={kinds}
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
      ) : machine.kind === "local" ? (
        <>
          <Button id="machine-directory" type="button" onClick={onChooseDirectory}>
            {machine.directoryName === undefined
              ? "choose directory"
              : `folder: ${machine.directoryName}`}
          </Button>
          {localPermission === "prompt" && onGrantDirectory !== undefined ? (
            <Button id="machine-directory-grant" type="button" onClick={onGrantDirectory}>
              re-authorise
            </Button>
          ) : null}
        </>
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
