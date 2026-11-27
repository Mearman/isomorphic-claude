import type { ReactElement } from "react";
import { Button } from "../controls/Button.tsx";

/** One session the page holds, as the switcher lists it. */
export interface SessionEntry {
  /** The name of the stored session. */
  readonly name: string;
  /** What the session's last status says, such as `running` or `exit 0`. */
  readonly status: string;
  /** Whether this is the session the page shows. */
  readonly shown: boolean;
}

/** The properties of a {@link Sessions}. */
export interface SessionsProps {
  readonly sessions: readonly SessionEntry[];
  /** Starts a new session beside the others; the one shown keeps running. */
  readonly onNew: () => void;
  /** Shows the session at this position in `sessions`. */
  readonly onSwitch: (index: number) => void;
}

/** The sessions of this tab: one button for each, and a button that starts another. A session that is not shown goes on running. */
export function Sessions({ sessions, onNew, onSwitch }: SessionsProps): ReactElement {
  return (
    <nav id="sessions" aria-label="Sessions">
      {sessions.map((entry, index) => (
        <Button
          key={entry.name}
          data-session={entry.name}
          aria-pressed={entry.shown}
          onPress={() => {
            onSwitch(index);
          }}
        >
          {entry.name} · {entry.status}
        </Button>
      ))}
      <Button id="new-session" onPress={onNew}>
        New session
      </Button>
    </nav>
  );
}
