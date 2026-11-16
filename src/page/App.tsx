import { useCallback, useReducer, type ReactElement } from "react";
import { Composer } from "./Composer.tsx";
import { FileTree } from "./FileTree.tsx";
import * as layout from "./layout.css.ts";
import { Options } from "./Options.tsx";
import type { FrameMessage } from "./protocol.ts";
import { RawOutput } from "./RawOutput.tsx";
import { RunnerFrame } from "./RunnerFrame.tsx";
import { initialState, reduce } from "./state.ts";
import { Stop } from "./Stop.tsx";
import { Transcript } from "./Transcript.tsx";

/** The chat page: a transcript of the conversation, the files the CLI sees, and the controls to send, stop and configure. */
export function App(): ReactElement {
  const [state, dispatch] = useReducer(reduce, undefined, initialState);
  const running = state.run !== null;
  const onMessage = useCallback((message: FrameMessage) => {
    dispatch({ type: "frame", message });
  }, []);
  const onStop = useCallback(() => {
    dispatch({ type: "stop" });
  }, []);

  return (
    <div className={layout.app}>
      <header className={layout.header}>
        <h1 className={layout.title}>Claude Code in the browser</h1>
        <span id="status" className={layout.status} {...(running ? { "data-running": true } : {})}>
          {state.status}
        </span>
      </header>
      <Transcript turns={state.turns} running={running} />
      <aside className={layout.side}>
        <h2 className={layout.sideTitle}>Files in /work</h2>
        <FileTree files={state.files} />
      </aside>
      <div className={layout.bottom}>
        <Composer
          draft={state.draft}
          running={running}
          onDraft={(value) => {
            dispatch({ type: "draft", value });
          }}
          onSend={() => {
            dispatch({ type: "send", origin: window.location.origin });
          }}
          onReset={() => {
            dispatch({ type: "reset" });
          }}
        >
          <Stop running={running} onStop={onStop} />
        </Composer>
        <Options
          options={state.options}
          onChange={(key, value) => {
            dispatch({ type: "option", key, value });
          }}
        />
        <RawOutput turn={state.turns.at(-1)} />
      </div>
      <RunnerFrame run={state.run} onMessage={onMessage} />
    </div>
  );
}
