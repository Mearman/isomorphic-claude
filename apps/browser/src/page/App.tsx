import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactElement,
} from "react";
import type { ListedRelease } from "claude-runtime/latest/registry.ts";
import type { CodeLoader, ReleaseLister } from "./latest/loader.ts";
import type { Files, FrameMessage } from "claude-runtime/host/protocol.ts";
import type { PageSession } from "./persistence.ts";
import { RunnerFrame } from "./RunnerFrame.tsx";
import { Toggle } from "./controls/Toggle.tsx";
import { TerminalView } from "./shell/TerminalView.tsx";
import { createInputChannel, createTerminalLink } from "./terminal-link.ts";
import { HostPanel } from "./shell/HostPanel.tsx";
import { Composer } from "./shell/Composer.tsx";
import { FileTree } from "./shell/FileTree.tsx";
import { Header } from "./shell/Header.tsx";
import { Options } from "./shell/Options.tsx";
import { PageFrame } from "./shell/PageFrame.tsx";
import { RawOutput } from "./shell/RawOutput.tsx";
import { Stop } from "./shell/Stop.tsx";
import { Transcript } from "./shell/Transcript.tsx";
import { StageError } from "claude-runtime/latest/errors.ts";
import { hostOf, initialState, needsCode, reduce } from "./state.ts";
import { STARTING_FILES, validateOptions, type CodeChoice } from "claude-runtime/host/scenario.ts";
import { machineOf } from "claude-runtime/host/machine.ts";

/** The properties of the {@link App}. */
export interface AppProps {
  /** Loads the Claude Code version the person chose; the first message waits for it. */
  readonly loadCode: CodeLoader;
  /** Lists the releases the registry publishes for the chosen platform, for the version control. */
  readonly listReleases: ReleaseLister;
  /** The version choice the page opens on, such as the one its address names; the default choice without it. */
  readonly initialCode?: CodeChoice;
  /** The stored session the page opens, saves into after each run and re-reads when another tab writes it; without it nothing outlives the tab. */
  readonly session?: PageSession;
}

/** How long the registry and platform must stand still before the releases are listed again, so typing a registry does not ask for each prefix. */
const LIST_DEBOUNCE_MS = 500;

/** The releases a registry lists for a platform, read again when either changes, and why they could not be read. */
function useReleases(
  list: ReleaseLister,
  registry: string,
  platform: CodeChoice["platform"],
): { list: readonly ListedRelease[]; error: string | null } {
  const [found, setFound] = useState<{ list: readonly ListedRelease[]; error: string | null }>({
    list: [],
    error: null,
  });
  useEffect(() => {
    let current = true;
    const timer = setTimeout(() => {
      list({ registry, platform }).then(
        (releases) => {
          if (current) setFound({ list: releases, error: null });
        },
        (error: unknown) => {
          if (current) {
            setFound({ list: [], error: error instanceof Error ? error.message : String(error) });
          }
        },
      );
    }, LIST_DEBOUNCE_MS);

    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [list, registry, platform]);

  return found;
}

/** What the page shows of a session's files: the starting files while the session holds none. */
function filesOrStarting(files: Readonly<Files>): Files {
  return Object.keys(files).length === 0 ? STARTING_FILES : files;
}

/** The chat page: a transcript of the conversation, the files the CLI sees, and the controls to send, stop and configure. The first message waits for the chosen Claude Code version to load, and falls back to the build-time bundle if anything fails. */
export function App({ loadCode, listReleases, initialCode, session }: AppProps): ReactElement {
  const [state, dispatch] = useReducer(
    reduce,
    {
      ...(initialCode === undefined ? {} : { code: initialCode }),
      ...(session === undefined ? {} : { name: session.id }),
    },
    initialState,
  );
  // Each load has a number; a load that was stopped, or replaced by a later one, finishes unheard.
  const loadNumber = useRef(0);
  const running = state.run !== null || state.loading !== null;
  const releases = useReleases(listReleases, state.code.registry, state.code.platform);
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
  // How many saves of this tab are still being written: a read that finished meanwhile may hold what a later save is about to replace, and adopting it would undo what the page shows.
  const saving = useRef(0);
  // Ticks whenever this tab changes what it stores (a new conversation, a save starting, a save ending): a read of the store that began before a tick and ended after it saw an older state than the page shows, and is left out.
  const clock = useRef(0);
  const signature = JSON.stringify([state.turns, state.sessionId]);
  // Until the stored session has been read once, a message or a new conversation would be lost: nothing is saved over a conversation this tab has not seen, and the read would bring it back.
  const [restored, setRestored] = useState(session === undefined);
  const reload = useCallback(() => {
    if (session === undefined) return;
    const started = clock.current;
    const savingAtStart = saving.current > 0;
    void session.load().then((snapshot) => {
      // A run writes the session's files as it goes, so a tab shows them while it works; the transcript is the run's own.
      if (runActive.current) {
        dispatch({ type: "files", files: filesOrStarting(snapshot.files) });

        return;
      }
      if (busy.current || savingAtStart || saving.current > 0 || clock.current !== started) return;
      session.adopt(snapshot);
      stored.current = JSON.stringify([snapshot.turns, snapshot.sessionId]);
      setRestored(true);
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
    saving.current += 1;
    clock.current += 1;
    void session.save({ turns: state.turns, sessionId: state.sessionId }).finally(() => {
      saving.current -= 1;
      clock.current += 1;
      reload();
    });
  }, [session, running, signature, state.turns, state.sessionId, reload]);
  // The read of the session's files that follows the end of a run: a message sent before it lands would start its process on files that lack what the run last wrote, such as the transcript the conversation resumes from.
  const filesRefresh = useRef<Promise<void>>(Promise.resolve());
  // One link for each run with a terminal, so a new run starts on an empty screen.
  const terminal = useMemo(
    () =>
      state.terminalRun === null ? undefined : { run: state.terminalRun, ...createTerminalLink() },
    [state.terminalRun],
  );
  // The standard input of the run the page hosts, one channel per run.
  const host = hostOf(state.run);
  const hostRun = host === null || state.run === null ? null : state.run.id;
  const hostInput = useMemo(() => (hostRun === null ? undefined : createInputChannel()), [hostRun]);
  // Whether the end of the hosted run's input has gone to it, so it goes once.
  const endSent = useRef<number | null>(null);
  useEffect(() => {
    if (host === null || hostInput === undefined || hostRun === null) return;
    const encoder = new TextEncoder();
    for (const line of host.outbox) hostInput.send({ type: "input", data: encoder.encode(line) });
    if (host.outbox.length > 0) dispatch({ type: "host-written", count: host.outbox.length });
    if (host.ended && endSent.current !== hostRun) {
      endSent.current = hostRun;
      hostInput.send({ type: "end" });
    }
  }, [host, hostInput, hostRun]);
  const onMessage = useCallback(
    (message: FrameMessage) => {
      if (session !== undefined && message.type === "done") {
        // The run's last writes may follow the last change this tab heard of: read the files once more.
        filesRefresh.current = session.load().then((snapshot) => {
          dispatch({ type: "files", files: filesOrStarting(snapshot.files) });
        });
      }
      if (message.type === "tty") terminal?.output.send(message.data);
      else dispatch({ type: "frame", message });
    },
    [session, terminal],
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
      void filesRefresh.current
        .then(async () => session.seed(STARTING_FILES))
        .then(() => {
          dispatch({ type: "send", origin, session: session.id });
        });
    };
    if (
      !needsCode(state) ||
      !validateOptions(state.options, { credential: state.credential, exact: state.exact }).ok ||
      typeof machineOf(state.machine, origin) === "string"
    ) {
      dispatchSend();

      return;
    }
    loadNumber.current += 1;
    const mine = loadNumber.current;
    dispatch({ type: "code-start" });
    void loadCode(
      { version: state.code.version, registry: state.code.registry, platform: state.code.platform },
      (progress) => {
        if (loadNumber.current === mine) dispatch({ type: "code-progress", progress });
      },
    ).then(
      (result) => {
        if (loadNumber.current !== mine) return;
        dispatch({ type: "code-done", result });
        dispatchSend();
      },
      (error: unknown) => {
        if (loadNumber.current !== mine) return;
        dispatch({
          type: "code-failed",
          failed:
            error instanceof StageError
              ? { stage: error.stage, message: error.message }
              : {
                  stage: "packument",
                  message: error instanceof Error ? error.message : String(error),
                },
        });
      },
    );
  };

  return (
    <PageFrame
      header={<Header status={state.status} running={running} source={state.source} />}
      transcript={
        // With the Terminal toggle off and no run going, the conversation shows, an interactive run's turns included.
        terminal === undefined || (!running && !state.interactive) ? (
          <Transcript turns={state.turns} running={running} />
        ) : (
          <TerminalView key={terminal.run} link={terminal} />
        )
      }
      files={<FileTree files={state.files} />}
      composer={
        <>
          <Composer
            draft={state.draft}
            running={running}
            accepting={host !== null && !host.ended}
            disabled={!restored}
            onDraft={(value) => {
              dispatch({ type: "draft", value });
            }}
            onSend={send}
            onReset={() => {
              clock.current += 1;
              if (!running) void session?.replaceFiles(STARTING_FILES);
              dispatch({ type: "reset" });
            }}
          >
            <>
              <Toggle
                id="interactive"
                isDisabled={running}
                isSelected={state.interactive}
                onChange={(value) => {
                  dispatch({ type: "interactive", value });
                }}
              >
                Terminal
              </Toggle>
              <Toggle
                id="exact"
                isDisabled={running}
                isSelected={state.exact}
                onChange={(value) => {
                  dispatch({ type: "exact", value });
                }}
              >
                Exact arguments
              </Toggle>
              <Toggle
                id="sdk-host"
                isDisabled={running}
                isSelected={state.sdkHost}
                onChange={(value) => {
                  dispatch({ type: "sdk-host", value });
                }}
              >
                SDK host
              </Toggle>
              <Stop running={running} onStop={onStop} escape={terminal === undefined} />
            </>
          </Composer>
          {host === null ? null : (
            <HostPanel
              host={host}
              onAnswer={(requestId, answer) => {
                dispatch({ type: "permission", requestId, answer });
              }}
              onInput={(requestId, answer) => {
                dispatch({ type: "input", requestId, answer });
              }}
              onEndInput={() => {
                dispatch({ type: "end-input" });
              }}
            />
          )}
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
            machine={{
              settings: state.machine,
              onChange: (patch) => {
                dispatch({ type: "machine", patch });
              },
            }}
            code={{
              settings: state.code,
              releases: releases.list,
              ...(releases.error === null ? {} : { error: releases.error }),
              onChange: (patch: Partial<CodeChoice>) => {
                dispatch({ type: "code-setting", patch });
              },
            }}
          />
          <RawOutput turns={state.turns.slice(state.newestRun)} />
        </>
      }
    >
      <RunnerFrame
        run={state.run}
        onMessage={onMessage}
        input={terminal === undefined ? hostInput : terminal.input}
      />
    </PageFrame>
  );
}
