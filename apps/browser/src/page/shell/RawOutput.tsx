import type { ReactElement } from "react";
import { Code } from "@mantine/core";
import { Disclosure } from "../controls/Disclosure.tsx";
import type { Turn } from "../state.ts";

/** Vertical gap between the summary button and the raw output code block. */
const OUTPUT_OFFSET = 4;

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
    <Disclosure fz="xs" c="dimmed" summary="Raw output and messages from the CLI">
      <Code id="raw" block mah="20vh" mt={OUTPUT_OFFSET}>
        {text}
      </Code>
    </Disclosure>
  );
}
