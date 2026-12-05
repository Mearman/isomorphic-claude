import { useEffect, useLayoutEffect, useRef, useState, type ReactElement } from "react";
import { frameMessageSchema, type FrameMessage } from "claude-runtime/host/protocol.ts";
import { runnerUrl } from "claude-runtime/host/smoke-frame.ts";
import type { Run } from "./state.ts";
import type { TerminalInput } from "claude-runtime/host/protocol.ts";
import type { Channel } from "./terminal-link.ts";

/** The properties of a {@link RunnerFrame}. */
export interface RunnerFrameProps {
  /** The run to host, or none. Each run is a new frame and so a new process. */
  readonly run: Run | null;
  readonly onMessage: (message: FrameMessage) => void;
  /** What goes to the process's standard input: the keys of an interactive run's terminal, or the lines the page writes to a run it hosts. */
  readonly input?: Channel<TerminalInput> | undefined;
}

/** Hosts one CLI process in a hidden frame and passes on what it posts. Removing the frame, by ending the run, ends the process with it. A run gives the frame the loaded bundle as a blob URL of it, in place of the build-time bundle the frame otherwise loads. */
export function RunnerFrame({ run, onMessage, input }: RunnerFrameProps): ReactElement | null {
  const frame = useRef<HTMLIFrameElement>(null);
  // The process listens only once it has started, which the first thing it posts shows (it subscribes to its input before it posts anything): input sent before then waits in the channel.
  const [started, setStarted] = useState<number | null>(null);
  const runId = run?.id;
  useEffect(() => {
    const listener = (event: MessageEvent<unknown>): void => {
      if (event.source !== frame.current?.contentWindow) return;
      const message = frameMessageSchema.safeParse(event.data);
      if (!message.success) return;
      if (runId !== undefined) setStarted(runId);
      onMessage(message.data);
    };
    window.addEventListener("message", listener);

    return () => {
      window.removeEventListener("message", listener);
    };
  }, [onMessage, runId]);

  useEffect(() => {
    if (runId === undefined || input === undefined || started !== runId) return undefined;

    return input.listen((message) => {
      frame.current?.contentWindow?.postMessage(message, window.location.origin);
    });
  }, [runId, input, started]);

  // A hosted run's state changes with each line it writes; its frame, scenario and bundle URL belong to the run alone, so they are made once per run, never again while it goes (a new URL would revoke the one the frame is importing).
  const scenario = run?.scenario;
  const bundle = run?.bundle;
  useLayoutEffect(() => {
    if (scenario === undefined || bundle === undefined) return undefined;
    // The frame reads the scenario, which carries any key or token in its environment, once as it loads; the page does not keep it past the run.
    const clear = (): void => {
      delete window.__SCENARIO;
    };
    // The frame imports the bundle from this URL, which the page revokes when the run ends.
    const bundleUrl = URL.createObjectURL(new Blob([bundle.bundle], { type: "text/javascript" }));
    window.__SCENARIO = {
      ...scenario,
      bundleUrl,
      assets: { ...bundle.assets },
      ...(bundle.binaryAssets === undefined ? {} : { binaryAssets: { ...bundle.binaryAssets } }),
    };

    return () => {
      clear();
      URL.revokeObjectURL(bundleUrl);
    };
  }, [scenario, bundle]);

  if (run === null) return null;

  return <iframe key={run.id} ref={frame} src={runnerUrl()} title="Claude Code process" hidden />;
}
