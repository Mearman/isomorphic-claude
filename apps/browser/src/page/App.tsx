import { useCallback, useEffect, useReducer, useRef, type ReactElement } from "react";
import type { LatestLoader } from "./latest/loader.ts";
import type { Files, FrameMessage } from "claude-runtime/host/protocol.ts";
import type { PageSession } from "./persistence.ts";
import { RunnerFrame } from "./RunnerFrame.tsx";
import { Composer } from "./shell/Composer.tsx";
import { FileTree } from "./shell/FileTree.tsx";
import { Header } from "./shell/Header.tsx";
import { Options } from "./shell/Options.tsx";
import { PageFrame } from "./shell/PageFrame.tsx";
import { RawOutput } from "./shell/RawOutput.tsx";
import { Stop } from "./shell/Stop.tsx";
import { Transcript } from "./shell/Transcript.tsx";
import { initialState, needsLatest, reduce } from "./state.ts";
import {
  STARTING_FILES,
  validateOptions,
  type LatestSettings,
} from "claude-runtime/host/scenario.ts";

/** The properties of the {@link App}. */
export interface AppProps {
  /** Loads the newest Claude Code when the person turns Latest on; without it the page has no Latest control and always runs the build-time bundle. */
  readonly loadLatest?: LatestLoader;
  /** The stored session the page opens, saves into after each run and re-reads when another tab writes it; without it nothing outlives the tab. */
  readonly session?: PageSession;
}

/** What the page shows of a session's files: the starting files while the session holds none. */
function filesOrStarting(files: Readonly<Files>): Files {
  return Object.keys(files).length === 0 ? STARTING_FILES : files;
}

/** The chat page: a transcript of the conversation, the files the CLI sees, and the controls to send, stop and configure. With Latest on, the first message waits for the newest Claude Code to load, and falls back to the build-time bundle if anything fails. */
export function App({ loadLatest, session }: AppProps): ReactElement {
  const [state, dispatch] = useReducer(reduce, undefined, initialState);
  // Each load has a number; a load that was stopped, or replaced by a later one, finishes unheard.
  const loadNumber = useRef(0);
  const running = state.run !== null || state.loading !== null;
  // What the stored session holds as far as this tab knows, so only a change is written.
  const stored = useRef<string | null>(null);
  // Whether a run or the loader works now: what is read from storage meanwhile is older than the run's own output and is left out.
  const busy = useRef(false);
  useEffect(() => {
    busy.current = running;
  }, [running]);
  // Whether a run works now: it writes the session's files itself, so a read of them meanwhile only updates the tree.
  const runActive = useRef(false);
  useEffect(() => {
    runActive.current = state.run !== null;
  }, [state.run]);
  const signature = JSON.stringify([state.turns, state.sessionId]);
  const reload = useCallback(() => {
    if (session === undefined) return;
    void session.load().then((snapshot) => {
      // A run writes the session's files as it goes, so a tab shows them while it works; the transcript is the run's own.
      if (runActive.current) {
        dispatch({ type: "files", files: filesOrStarting(snapshot.files) });

        return;
      }
      if (busy.current) return;
      session.adopt(snapshot);
      stored.current = JSON.stringify([snapshot.turns, snapshot.sessionId]);
      dispatch({ type: "restore", snapshot });
    });
  }, [session]);
  useEffect(() => {
    if (session === undefined) return undefined;
    reload();

    return session.watch(reload);
  }, [session, reload]);
  useEffect(() => {
    if (session === undefined || running || stored.current === null) return;
    if (stored.current === signature) return;
    stored.current = signature;
    void session.save({ turns: state.turns, sessionId: state.sessionId }).then(reload);
  }, [session, running, signature, state.turns, state.sessionId, reload]);
  const onMessage = useCallback(
    (message: FrameMessage) => {
      if (session !== undefined && message.type === "done") {
        // The run's last writes may follow the last change this tab heard of: read the files once more.
        void session.load().then((snapshot) => {
          dispatch({ type: "files", files: filesOrStarting(snapshot.files) });
        });
      }
      dispatch({ type: "frame", message });
    },
    [session],
  );
  const onStop = useCallback(() => {
    loadNumber.current += 1;
    dispatch({ type: "stop" });
  }, []);
  const send = (): void => {
    const origin = window.location.origin;
    // The process works on the session's own files: a session that holds none yet is given the starting files first.
    const dispatchSend = (): void => {
      if (session === undefined) {
        dispatch({ type: "send", origin });

        return;
      }
      void session.seed(STARTING_FILES).then(() => {
        dispatch({ type: "send", origin, session: session.id });
      });
    };
    if (
      loadLatest === undefined ||
      !needsLatest(state) ||
      !validateOptions(state.options, state.credential).ok
    ) {
      dispatchSend();

      return;
    }
    loadNumber.current += 1;
    const mine = loadNumber.current;
    dispatch({ type: "latest-start" });
    void loadLatest(
      { registry: state.latest.registry, platform: state.latest.platform },
      (progress) => {
        if (loadNumber.current === mine) dispatch({ type: "latest-progress", progress });
      },
    ).then(
      (result) => {
        if (loadNumber.current !== mine) return;
        dispatch({ type: "latest-done", result });
        dispatchSend();
      },
      (error: unknown) => {
        if (loadNumber.current !== mine) return;
        dispatch({
          type: "latest-failed",
          message: error instanceof Error ? error.message : String(error),
        });
      },
    );
  };

  return (
    <PageFrame
      header={<Header status={state.status} running={running} source={state.source} />}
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
            onSend={send}
            onReset={() => {
              if (!running) void session?.replaceFiles(STARTING_FILES);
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
            credential={{
              settings: state.credential,
              onChange: (patch) => {
                dispatch({ type: "credential", patch });
              },
            }}
            {...(loadLatest === undefined
              ? {}
              : {
                  latest: {
                    settings: state.latest,
                    onChange: (patch: Partial<LatestSettings>) => {
                      dispatch({ type: "latest-setting", patch });
                    },
                  },
                })}
          />
          <RawOutput turn={state.turns.at(-1)} />
        </>
      }
    >
      <RunnerFrame run={state.run} onMessage={onMessage} />
    </PageFrame>
  );
}
