import type { ReactElement } from "react";
import { Disclosure } from "../controls/Disclosure.tsx";
import * as styles from "./files.css.ts";
import type { Turn } from "../state.ts";

/** The properties of a {@link RawOutput}. */
export interface RawOutputProps {
  /** The turns of the newest run, whose output is shown, or none before the first message. A run the page hosts has a turn for each message sent to it, each with the output that answered it. */
  readonly turns: readonly Turn[];
}

/** The CLI's raw standard output and standard error for the newest run, collapsed. */
export function RawOutput({ turns }: RawOutputProps): ReactElement {
  const stdout = turns.map((turn) => turn.stdout).join("");
  const stderr = turns.at(-1)?.stderr ?? "";
  const text = stdout + (stderr === "" ? "" : `\n--- stderr ---\n${stderr}`);

  return (
    <Disclosure className={styles.raw} summary="Raw output and messages from the CLI">
      <pre id="raw" className={styles.rawOutput}>
        {text}
      </pre>
    </Disclosure>
  );
}
