import type { ReactElement } from "react";
import { describeSource, type Source } from "../latest/source.ts";
import * as layout from "./layout.css.ts";

/** The properties of a {@link Header}. */
export interface HeaderProps {
  /** The run status line: idle, running, the exit of the last process or why it stopped. */
  readonly status: string;
  /** Whether a process is running, which marks the status line as live. */
  readonly running: boolean;
  /** The bundle messages run on, once latest mode has decided; none before that and when latest mode is off. */
  readonly source?: Source | null;
}

/** The page title, the status line of the newest run and, when latest mode has decided, the line that says which bundle runs. */
export function Header({ status, running, source = null }: HeaderProps): ReactElement {
  return (
    <header className={layout.header}>
      <h1 className={layout.title}>Claude Code in the browser</h1>
      <span id="status" className={layout.status} {...(running ? { "data-running": true } : {})}>
        {status}
      </span>
      {source === null ? null : (
        <span id="source" className={layout.source} data-kind={source.kind}>
          {describeSource(source)}
        </span>
      )}
    </header>
  );
}
