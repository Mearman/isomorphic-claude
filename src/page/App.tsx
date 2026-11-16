import { useCallback, useReducer, type ReactElement } from "react";
import type { FrameMessage } from "./protocol.ts";
import { RunnerFrame } from "./RunnerFrame.tsx";
import { Composer } from "./shell/Composer.tsx";
import { FileTree } from "./shell/FileTree.tsx";
import { Header } from "./shell/Header.tsx";
import { Options } from "./shell/Options.tsx";
import { PageFrame } from "./shell/PageFrame.tsx";
import { RawOutput } from "./shell/RawOutput.tsx";
import { Stop } from "./shell/Stop.tsx";
import { Transcript } from "./shell/Transcript.tsx";
import { initialState, reduce } from "./state.ts";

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
    <PageFrame
      header={<Header status={state.status} running={running} />}
      transcript={<Transcript turns={state.turns} running={running} />}
      files={<FileTree files={state.files} />}
      composer={
        <>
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
        </>
      }
    >
      <RunnerFrame run={state.run} onMessage={onMessage} />
    </PageFrame>
  );
}
