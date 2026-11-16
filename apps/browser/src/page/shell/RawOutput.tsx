import type { ReactElement } from "react";
import { Disclosure } from "../controls/Disclosure.tsx";
import * as styles from "./files.css.ts";
import type { Turn } from "../state.ts";

/** The properties of a {@link RawOutput}. */
export interface RawOutputProps {
  /** The newest turn, whose output is shown, or none before the first message. */
  readonly turn: Turn | undefined;
}

/** The CLI's raw standard output and standard error for the newest message, collapsed. */
export function RawOutput({ turn }: RawOutputProps): ReactElement {
  const text =
    turn === undefined
      ? ""
      : turn.stdout + (turn.stderr === "" ? "" : `\n--- stderr ---\n${turn.stderr}`);

  return (
    <Disclosure className={styles.raw} summary="Raw output and messages from the CLI">
      <pre id="raw" className={styles.rawOutput}>
        {text}
      </pre>
    </Disclosure>
  );
}
