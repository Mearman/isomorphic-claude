import type { ReactElement } from "react";
import * as layout from "./layout.css.ts";

/** The properties of a {@link Header}. */
export interface HeaderProps {
  /** The run status line: idle, running, the exit of the last process or why it stopped. */
  readonly status: string;
  /** Whether a process is running, which marks the status line as live. */
  readonly running: boolean;
}

/** The page title and the status line of the newest run. */
export function Header({ status, running }: HeaderProps): ReactElement {
  return (
    <header className={layout.header}>
      <h1 className={layout.title}>Claude Code in the browser</h1>
      <span id="status" className={layout.status} {...(running ? { "data-running": true } : {})}>
        {status}
      </span>
    </header>
  );
}
