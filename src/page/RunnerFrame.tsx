import { useEffect, useRef, type ReactElement } from "react";
import { frameMessageSchema, type FrameMessage } from "./protocol.ts";
import type { Run } from "./state.ts";

/** The properties of a {@link RunnerFrame}. */
export interface RunnerFrameProps {
  /** The run to host, or none. Each run is a new frame and so a new process. */
  readonly run: Run | null;
  readonly onMessage: (message: FrameMessage) => void;
}

/** Hosts one CLI process in a hidden frame and passes on what it posts. Removing the frame, by ending the run, ends the process with it. */
export function RunnerFrame({ run, onMessage }: RunnerFrameProps): ReactElement | null {
  const frame = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    const listener = (event: MessageEvent<unknown>): void => {
      if (event.source !== frame.current?.contentWindow) return;
      const message = frameMessageSchema.safeParse(event.data);
      if (message.success) onMessage(message.data);
    };
    window.addEventListener("message", listener);

    return () => {
      window.removeEventListener("message", listener);
    };
  }, [onMessage]);

  if (run === null) return null;
  const { scenario } = run;

  return (
    <iframe
      key={run.id}
      ref={(element) => {
        // The frame's script reads this through `window.parent` when it loads, which is after this commit.
        if (element !== null) window.__SCENARIO = scenario;
        frame.current = element;
      }}
      src="/runner.html"
      title="Claude Code process"
      hidden
    />
  );
}
