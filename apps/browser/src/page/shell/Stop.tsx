import { useEffect, type ReactElement } from "react";
import { Button } from "../controls/Button.tsx";

/** The properties of a {@link Stop}. */
export interface StopProps {
  readonly running: boolean;
  readonly onStop: () => void;
}

/** The control that stops a run, shown only while one is going. Escape stops it as well, anywhere on the page. */
export function Stop({ running, onStop }: StopProps): ReactElement | null {
  useEffect(() => {
    if (!running) return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      onStop();
    };
    document.addEventListener("keydown", onKeyDown);

    return () => {
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [running, onStop]);

  return running ? (
    <Button id="stop" onPress={onStop}>
      Stop
    </Button>
  ) : null;
}
