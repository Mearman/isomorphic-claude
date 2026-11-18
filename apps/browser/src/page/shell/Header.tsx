import type { ReactElement } from "react";
import { describeSource, type Source } from "../latest/source.ts";
import * as layout from "./layout.css.ts";

/** The properties of a {@link Header}. */
export interface HeaderProps {
  /** The run status line: idle, running, the exit of the last process or why it stopped. */
  readonly status: string;
  /** Whether a process is running, which marks the status line as live. */
  readonly running: boolean;
  /** The Claude Code version messages run on, once it has loaded; none before that. */
  readonly source?: Source | null;
}

/** The page title, the status line of the newest run and, once a version has loaded, the line that says which one runs. */
export function Header({ status, running, source = null }: HeaderProps): ReactElement {
  return (
    <header className={layout.header}>
      <h1 className={layout.title}>Claude Code in the browser</h1>
      <span id="status" className={layout.status} {...(running ? { "data-running": true } : {})}>
        {status}
      </span>
      {source === null ? null : (
        <span id="source" className={layout.source}>
          {describeSource(source)}
        </span>
      )}
    </header>
  );
}
