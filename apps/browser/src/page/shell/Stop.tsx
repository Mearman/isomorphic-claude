import { useEffect, type ReactElement } from "react";
import { Button } from "../controls/Button.tsx";

/** The properties of a {@link Stop}. */
export interface StopProps {
  readonly running: boolean;
  readonly onStop: () => void;
  /** Whether Escape stops the run as well; not in a terminal, where Escape is a key of the program. Default true. */
  readonly escape?: boolean;
}

/** The control that stops a run, shown only while one is going. Unless told not to, Escape stops it as well, anywhere on the page. */
export function Stop({ running, onStop, escape = true }: StopProps): ReactElement | null {
  useEffect(() => {
    if (!running || !escape) return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      onStop();
    };
    document.addEventListener("keydown", onKeyDown);

    return () => {
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [running, onStop, escape]);

  return running ? (
    <Button id="stop" onClick={onStop}>
      Stop
    </Button>
  ) : null;
}
