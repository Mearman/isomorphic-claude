import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactElement,
} from "react";
import { Stack } from "@mantine/core";
import {
  clearOpfsCaches,
  inspectOpfsCaches,
  type OpfsCacheSummary,
} from "claude-runtime/latest/cache.ts";
import type { Files, FrameMessage } from "claude-runtime/host/protocol.ts";
import {
  BASE_36,
  diffModifiedWorkPaths,
  filesOrStarting,
  LiveRun,
  LOADING_TICK_MS,
  readOpfsCacheSummary,
  useReleases,
  type AppProps,
} from "./app-helpers.tsx";
import type { PageSession } from "./persistence.ts";
import { DEFAULT_DRAFT, hostOf, initialState, needsCode, reduce } from "./state.ts";
import { buildKeyOf, type AppVersionInfo } from "./app-version.ts";
import { applyAppUpdate, useAutoUpdate } from "./auto-update.ts";
import { testCredential, type CredentialTestResult } from "./credential-check.ts";
import { clearBunfsInWorker } from "./isolation.ts";
import { readStoredRelayUrl, writeStoredRelayUrl } from "./relay-storage.ts";
import { Sessions } from "./shell/Sessions.tsx";
import { Toggle } from "./controls/Toggle.tsx";
import { TerminalView } from "./shell/TerminalView.tsx";
import { createInputChannel } from "./terminal-link.ts";
import { createTerminalLinks } from "./terminal-links.ts";
import { HostPanel } from "./shell/HostPanel.tsx";
import { Composer } from "./shell/Composer.tsx";
import { FileTree } from "./shell/FileTree.tsx";
import { Header } from "./shell/Header.tsx";
import { LoadProgressCard } from "./shell/LoadProgressCard.tsx";
import { Options } from "./shell/Options.tsx";
import { PageFrame } from "./shell/PageFrame.tsx";
import { RawOutput } from "./shell/RawOutput.tsx";
import { SignInBanner } from "./shell/SignInBanner.tsx";
import { Stop } from "./shell/Stop.tsx";
import { Transcript } from "./shell/Transcript.tsx";
import { isSafeBrowserUrl } from "./terminal-urls.ts";
import { StageError, type LatestStage } from "claude-runtime/latest/errors.ts";
import { CLAUDE_VERSIONS } from "claude-runtime/latest/versions.ts";
import { describeLoading } from "./latest/source.ts";
import {
  normalizeRelayUrl,
  STARTING_FILES,
  validateOptions,
  type CodeChoice,
} from "claude-runtime/host/scenario.ts";
import { machineOf, storageOf } from "claude-runtime/host/machine.ts";

/** The chat page: a transcript of the conversation, the files the CLI sees, and the controls to send, stop and configure. The first message waits for the chosen Claude Code version to load, and falls back to the build-time bundle if anything fails. */
export function App({
  loadCode,
  listReleases,
  initialCode,
  initialStorage,
  session: firstSession,
  openSession,
  hasLocalDirectory,
  onPickDirectory,
  onRestoreDirectory,
  hasRelay,
  hasGateway,
  appVersion,
  checkForUpdate,
  applyUpdate,
  updateIntervalMs,
}: AppProps): ReactElement {
  const [state, dispatch] = useReducer(reduce, null, () =>
    initialState({
      ...(initialCode === undefined ? {} : { code: initialCode }),
      ...(initialStorage === undefined ? {} : { storage: initialStorage }),
      ...(firstSession === undefined ? {} : { name: firstSession.id }),
      ...(hasRelay === undefined ? {} : { hasRelay }),
      ...(hasGateway === undefined ? {} : { hasGateway }),
      relayUrl: readStoredRelayUrl(),
    }),
  );
  // The stored sessions this tab has opened, by name; the one shown is the session every read and write below goes to.
  const [stores, setStores] = useState<ReadonlyMap<string, PageSession>>(
    () => new Map(firstSession === undefined ? [] : [[firstSession.id, firstSession]]),
  );
  const session = stores.get(state.name);
  // Each load has a number; a load that was stopped, or replaced by a later one, finishes unheard.
  const loadNumber = useRef(0);
  const running = state.run !== null || state.loading !== null;
  const loadingStage = state.loading?.stage ?? null;
  const [elapsed, setElapsed] = useState<{
    readonly stage: LatestStage;
    readonly seconds: number;
  } | null>(null);
  const [localPermission, setLocalPermission] = useState<"none" | "granted" | "prompt" | "denied">(
    "none",
  );
  const [testingCredential, setTestingCredential] = useState(false);
  const [credentialTestResult, setCredentialTestResult] = useState<CredentialTestResult | null>(
    null,
  );
  const [signInBanner, setSignInBanner] = useState<{
    readonly run: number;
    readonly url: string;
  } | null>(null);
  const hasCustomRelay = normalizeRelayUrl(state.options.relayUrl ?? "") !== null;
  const effectiveHasRelay = state.hasRelay || hasCustomRelay;
  const effectiveHasGateway = state.hasGateway || hasCustomRelay;
  const [cacheSummary, setCacheSummary] = useState<OpfsCacheSummary | null>(null);
  const [clearingCache, setClearingCache] = useState(false);
  const [turnBaseline, setTurnBaseline] = useState<Files | null>(null);
  const refreshCacheSummary = useCallback(() => {
    void readOpfsCacheSummary().then((summary) => {
      setCacheSummary(summary);
    });
  }, []);
  useEffect(() => {
    let active = true;
    void readOpfsCacheSummary().then((summary) => {
      if (active) setCacheSummary(summary);
    });

    return () => {
      active = false;
    };
  }, []);
  const handleClearCache = useCallback(() => {
    const storage: StorageManager | undefined =
      typeof navigator === "undefined" ? undefined : navigator.storage;
    if (storage === undefined || typeof Reflect.get(storage, "getDirectory") !== "function") {
      return;
    }
    setClearingCache(true);
    void clearOpfsCaches(storage)
      .then(async () => clearBunfsInWorker())
      .then(async () => {
        dispatch({ type: "code-cache-cleared" });
        setCacheSummary(await inspectOpfsCaches(storage));
      })
      .catch(() => undefined)
      .finally(() => {
        setClearingCache(false);
      });
  }, []);
  const credentialTestNumber = useRef(0);
  const resetCredentialTest = useCallback(() => {
    credentialTestNumber.current += 1;
    setTestingCredential(false);
    setCredentialTestResult(null);
  }, []);
  const runCredentialTest = useCallback(async () => {
    credentialTestNumber.current += 1;
    const mine = credentialTestNumber.current;
    setTestingCredential(true);
    const result = await testCredential({
      credential: state.credential,
      gatewayPort: state.options.gateway,
      origin: window.location.origin,
      hasRelay: state.hasRelay,
      hasGateway: state.hasGateway,
      hasHeldSignIn: Object.keys(state.held).length > 0,
      ...(state.options.relayUrl === undefined ? {} : { relayUrl: state.options.relayUrl }),
    });
    if (credentialTestNumber.current !== mine) return;
    setCredentialTestResult(result);
    setTestingCredential(false);
  }, [
    state.credential,
    state.options.gateway,
    state.options.relayUrl,
    state.hasRelay,
    state.hasGateway,
    state.held,
  ]);
  useEffect(() => {
    if (loadingStage === null) return undefined;
    const startedAt = Date.now();
    const timer = setInterval(() => {
      setElapsed({
        stage: loadingStage,
        seconds: Math.floor((Date.now() - startedAt) / LOADING_TICK_MS),
      });
    }, LOADING_TICK_MS);

    return () => {
      clearInterval(timer);
    };
  }, [loadingStage]);
  const loadingSeconds =
    loadingStage !== null && elapsed?.stage === loadingStage ? elapsed.seconds : 0;
  const displayStatus =
    state.loading === null ? state.status : describeLoading(state.loading, loadingSeconds);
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
  const [savingCount, setSavingCount] = useState(0);
  // Ticks whenever this tab changes what it stores (a new conversation, a save starting, a save ending): a read of the store that began before a tick and ended after it saw an older state than the page shows, and is left out.
  const clock = useRef(0);
  const signature = JSON.stringify([state.turns, state.sessionId]);
  // Until the stored session has been read once, a message or a new conversation would be lost: nothing is saved over a conversation this tab has not seen, and the read would bring it back.
  const [restored, setRestored] = useState(firstSession === undefined);
  const triggerUpdate = useCallback(
    (target: Readonly<AppVersionInfo>) => {
      if (applyUpdate !== undefined) {
        applyUpdate(target);

        return;
      }
      void applyAppUpdate({ targetKey: buildKeyOf(target) });
    },
    [applyUpdate],
  );
  const hasAnyRun = running || state.background.some((parked) => parked.run !== null);
  const draftUntouched = state.draft.trim() === "" || state.draft === DEFAULT_DRAFT;
  const historySafe = session !== undefined ? savingCount === 0 : state.turns.length === 0;
  const safeToAutoReload =
    restored &&
    !hasAnyRun &&
    draftUntouched &&
    state.credential.value === "" &&
    historySafe &&
    state.terminalRun === null &&
    state.background.length === 0;
  const availableUpdate = useAutoUpdate({
    current: appVersion,
    check: checkForUpdate,
    safeToAutoReload,
    apply: triggerUpdate,
    ...(updateIntervalMs === undefined ? {} : { intervalMs: updateIntervalMs }),
  });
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
    setSavingCount((count) => count + 1);
    clock.current += 1;
    void session.save({ turns: state.turns, sessionId: state.sessionId }).finally(() => {
      saving.current -= 1;
      setSavingCount((count) => Math.max(0, count - 1));
      clock.current += 1;
      reload();
    });
  }, [session, running, signature, state.turns, state.sessionId, reload]);
  // The read of the session's files that follows the end of a run: a message sent before it lands would start its process on files that lack what the run last wrote, such as the transcript the conversation resumes from.
  const filesRefresh = useRef<Promise<void>>(Promise.resolve());
  // One link for each run with a terminal, kept for as long as the page lives, so a new run starts on an empty screen and a session parked behind another shows its terminal as the run left it.
  const [terminalLinks] = useState(createTerminalLinks);
  const terminal = useMemo(
    () =>
      state.terminalRun === null
        ? undefined
        : { run: state.terminalRun, ...terminalLinks.of(state.terminalRun) },
    [terminalLinks, state.terminalRun],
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
  // The run the page shows, for a frame to tell it from a run parked behind it.
  const shownRun = useRef<number | null>(null);
  useEffect(() => {
    shownRun.current = state.run?.id ?? null;
  }, [state.run]);
  const onFrame = useCallback(
    (message: FrameMessage, run: number) => {
      const shown = run === shownRun.current;
      if (shown && session !== undefined && message.type === "done") {
        // The run's last writes may follow the last change this tab heard of: read the files once more.
        filesRefresh.current = session.load().then((snapshot) => {
          dispatch({ type: "files", files: filesOrStarting(snapshot.files) });
        });
      }
      if (message.type === "open-url") {
        if (shown && isSafeBrowserUrl(message.url)) {
          setSignInBanner({ run, url: message.url });
        }

        return;
      }
      if (shown && message.type === "done") {
        setSignInBanner((prev) => (prev?.run === run ? null : prev));
      }
      if (message.type === "tty") terminalLinks.of(run).output.send(message.data);
      else dispatch({ type: "frame", message, run });
    },
    [session, terminalLinks],
  );
  // What each parked session's store holds as far as this tab knows: a parked session whose run has ended writes its turns once.
  const parkedSaved = useRef(new Map<string, string>());
  useEffect(() => {
    state.background.forEach((parked) => {
      const store = stores.get(parked.name);
      if (store === undefined || parked.run !== null) return;
      const parkedSignature = JSON.stringify([parked.turns, parked.sessionId]);
      if (parkedSaved.current.get(parked.name) === parkedSignature) return;
      parkedSaved.current.set(parked.name, parkedSignature);
      void store.save({ turns: parked.turns, sessionId: parked.sessionId });
    });
  }, [state.background, stores]);
  const startSession = (): void => {
    if (openSession === undefined || state.loading !== null) return;
    const name = `${state.name.replace(/-s[0-9a-z]+$/u, "")}-s${Date.now().toString(BASE_36)}`;
    void openSession(name, storageOf(state.machine)).then((store) => {
      setStores((earlier) => new Map(earlier).set(name, store));
      stored.current = "";
      clock.current += 1;
      setRestored(true);
      setTurnBaseline(null);
      dispatch({ type: "new-session", name });
    });
  };
  const switchSession = (index: number): void => {
    stored.current = "";
    clock.current += 1;
    setTurnBaseline(null);
    dispatch({ type: "switch", index });
  };
  const onStop = useCallback(() => {
    loadNumber.current += 1;
    dispatch({ type: "stop" });
  }, []);
  const send = (): void => {
    const origin = window.location.origin;
    const machineOrigin = normalizeRelayUrl(state.options.relayUrl ?? "") ?? origin;
    if (state.machine.kind === "local" && localPermission !== "granted") {
      return;
    }
    // The process works on the session's own files: a session that holds none yet is given the starting files first.
    const dispatchSend = (): void => {
      setTurnBaseline(state.files);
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
      !validateOptions(state.options, {
        credential: state.credential,
        exact: state.exact,
        hasRelay: state.hasRelay,
        hasGateway: state.hasGateway,
      }).ok ||
      typeof machineOf(state.machine, machineOrigin) === "string"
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
        refreshCacheSummary();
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

  const fallbackVersion =
    state.failed !== null && state.code.version !== CLAUDE_VERSIONS.latestTested
      ? CLAUDE_VERSIONS.latestTested
      : null;
  const loadProgress = (
    <LoadProgressCard
      version={state.code.version}
      loading={state.loading}
      failed={state.failed}
      elapsedSeconds={loadingSeconds}
      fallbackVersion={fallbackVersion}
      onCancel={onStop}
      onRetry={send}
      onSwitchVersion={(version) => {
        dispatch({ type: "code-setting", patch: { version } });
      }}
    />
  );

  const activeSignInBanner =
    signInBanner !== null && state.run !== null && signInBanner.run === state.run.id ? (
      <SignInBanner
        url={signInBanner.url}
        onDismiss={() => {
          setSignInBanner(null);
        }}
      />
    ) : null;
  const hasPaneBanner =
    state.loading !== null || state.failed !== null || activeSignInBanner !== null;
  const handleTerminalSignInUrl = useCallback((url: string) => {
    const activeRun = shownRun.current;
    if (activeRun !== null && isSafeBrowserUrl(url)) {
      setSignInBanner({ run: activeRun, url });
    }
  }, []);

  const handleSaveFile = useCallback(
    (filePath: string, content: string) => {
      if (running || state.machine.kind !== "memory") return;
      const nextFiles: Files = { ...state.files, [filePath]: content };
      clock.current += 1;
      dispatch({ type: "files", files: nextFiles });
      void session?.replaceFiles(nextFiles).then(() => {
        reload();
      });
    },
    [running, state.machine.kind, state.files, session, reload],
  );
  const handleDeleteFile = useCallback(
    (filePath: string) => {
      if (running || state.machine.kind !== "memory") return;
      const nextFiles: Files = Object.fromEntries(
        Object.entries(state.files).filter(([existing]) => existing !== filePath),
      );
      clock.current += 1;
      dispatch({ type: "files", files: nextFiles });
      void session?.replaceFiles(nextFiles).then(() => {
        reload();
      });
    },
    [running, state.machine.kind, state.files, session, reload],
  );
  const modifiedPaths = useMemo(
    () =>
      turnBaseline === null ? new Set<string>() : diffModifiedWorkPaths(turnBaseline, state.files),
    [turnBaseline, state.files],
  );

  return (
    <PageFrame
      header={
        <Header
          status={displayStatus}
          running={running}
          source={state.source}
          appVersion={appVersion ?? null}
          availableUpdate={availableUpdate}
          onApplyUpdate={() => {
            if (availableUpdate !== null) triggerUpdate(availableUpdate);
          }}
          fallbackVersion={fallbackVersion}
          onSwitchVersion={(version) => {
            dispatch({ type: "code-setting", patch: { version } });
          }}
        />
      }
      transcript={
        // With the Terminal toggle off and no run going, the conversation shows, an interactive run's turns included.
        terminal === undefined || (!running && !state.interactive) ? (
          <Transcript
            turns={state.turns}
            running={running}
            hasRelay={effectiveHasRelay}
            hasGateway={effectiveHasGateway}
            onSelectPrompt={(prompt) => {
              dispatch({ type: "draft", value: prompt });
            }}
            banner={
              hasPaneBanner ? (
                <>
                  {loadProgress}
                  {activeSignInBanner}
                </>
              ) : null
            }
          />
        ) : (
          <Stack gap="sm" miw={0} mih={0}>
            {loadProgress}
            {activeSignInBanner}
            <TerminalView
              key={terminal.run}
              link={terminal}
              onSignInUrl={handleTerminalSignInUrl}
            />
          </Stack>
        )
      }
      files={
        <FileTree
          files={state.files}
          modifiedPaths={modifiedPaths}
          editable={state.machine.kind === "memory" && !running}
          onSaveFile={handleSaveFile}
          onDeleteFile={handleDeleteFile}
        />
      }
      composer={
        <>
          {openSession === undefined ? null : (
            <Sessions
              sessions={[
                {
                  name: state.name,
                  status: state.loading !== null ? "preparing" : state.status,
                  shown: true,
                },
                ...state.background.map((parked) => ({
                  name: parked.name,
                  status: parked.status,
                  shown: false,
                })),
              ]}
              onNew={startSession}
              onSwitch={(index) => {
                switchSession(index - 1);
              }}
            />
          )}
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
              resetCredentialTest();
              setTurnBaseline(null);
              if (!running) void session?.replaceFiles(STARTING_FILES);
              dispatch({ type: "reset" });
            }}
          >
            <>
              <Toggle
                id="interactive"
                disabled={running}
                active={state.interactive}
                onActiveChange={(value) => {
                  dispatch({ type: "interactive", value });
                }}
              >
                Terminal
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
              if (key === "gateway") resetCredentialTest();
              dispatch({ type: "option", key, value });
            }}
            relayUrl={state.options.relayUrl ?? ""}
            onRelayUrlChange={(value) => {
              writeStoredRelayUrl(value);
              resetCredentialTest();
              dispatch({ type: "option", key: "relayUrl", value });
            }}
            {...(cacheSummary === null
              ? {}
              : {
                  cache: {
                    summary: cacheSummary,
                    clearing: clearingCache,
                    onClear: handleClearCache,
                  },
                })}
            advancedToggles={
              <>
                <Toggle
                  id="exact"
                  disabled={running}
                  active={state.exact}
                  onActiveChange={(value) => {
                    dispatch({ type: "exact", value });
                  }}
                >
                  Exact arguments
                </Toggle>
                <Toggle
                  id="sdk-host"
                  disabled={running}
                  active={state.sdkHost}
                  onActiveChange={(value) => {
                    dispatch({ type: "sdk-host", value });
                  }}
                >
                  SDK host
                </Toggle>
              </>
            }
            credential={{
              settings: state.credential,
              onChange: (patch) => {
                resetCredentialTest();
                dispatch({ type: "credential", patch });
              },
              testing: testingCredential,
              testResult: credentialTestResult,
              onTest: () => {
                void runCredentialTest();
              },
            }}
            machine={{
              settings: state.machine,
              ...(hasLocalDirectory === undefined ? {} : { hasLocalDirectory }),
              localPermission,
              onChooseDirectory: () => {
                if (onPickDirectory === undefined || running) return;
                void onPickDirectory(state.name).then(
                  (picked) => {
                    if (picked === undefined) return;
                    setLocalPermission("granted");
                    setStores((earlier) => new Map(earlier).set(state.name, picked.session));
                    stored.current = "";
                    clock.current += 1;
                    setRestored(true);
                    dispatch({
                      type: "machine",
                      patch: { kind: "local", directoryName: picked.name },
                    });
                  },
                  () => undefined,
                );
              },
              onGrantDirectory: () => {
                if (onRestoreDirectory === undefined || running) return;
                void onRestoreDirectory(state.name, true).then(
                  (restoredDir) => {
                    if (restoredDir === undefined) return;
                    setLocalPermission(restoredDir.permission);
                    if (restoredDir.session !== undefined) {
                      const grantedSession = restoredDir.session;
                      setStores((earlier) => new Map(earlier).set(state.name, grantedSession));
                      stored.current = "";
                      clock.current += 1;
                      setRestored(true);
                    }
                    dispatch({
                      type: "machine",
                      patch: { kind: "local", directoryName: restoredDir.name },
                    });
                  },
                  () => undefined,
                );
              },
              onChange: (patch) => {
                const nextStorage = patch.storage;
                const prevStorage = storageOf(state.machine);
                dispatch({ type: "machine", patch });
                if (patch.kind === "local" && onRestoreDirectory !== undefined && !running) {
                  void onRestoreDirectory(state.name, false).then(
                    (restoredDir) => {
                      if (restoredDir === undefined) {
                        setLocalPermission("none");

                        return;
                      }
                      setLocalPermission(restoredDir.permission);
                      if (restoredDir.session !== undefined) {
                        const grantedSession = restoredDir.session;
                        setStores((earlier) => new Map(earlier).set(state.name, grantedSession));
                        stored.current = "";
                        clock.current += 1;
                        setRestored(true);
                      }
                      dispatch({
                        type: "machine",
                        patch: { directoryName: restoredDir.name },
                      });
                    },
                    () => undefined,
                  );

                  return;
                }
                if (patch.kind === "memory" && openSession !== undefined && !running) {
                  void openSession(state.name, nextStorage ?? prevStorage).then(
                    (store) => {
                      setStores((earlier) => new Map(earlier).set(state.name, store));
                      stored.current = "";
                      clock.current += 1;
                      setRestored(true);
                    },
                    () => undefined,
                  );

                  return;
                }
                if (
                  nextStorage !== undefined &&
                  nextStorage !== prevStorage &&
                  openSession !== undefined &&
                  !running
                ) {
                  void openSession(state.name, nextStorage).then(
                    (store) => {
                      setStores((earlier) => new Map(earlier).set(state.name, store));
                      stored.current = "";
                      clock.current += 1;
                      setRestored(true);
                    },
                    () => undefined,
                  );
                }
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
            hasRelay={effectiveHasRelay}
            hasGateway={effectiveHasGateway}
          />
          <RawOutput turns={state.turns.slice(state.newestRun)} />
        </>
      }
    >
      {[state.run, ...state.background.map((parked) => parked.run)].flatMap((run) =>
        run === null
          ? []
          : [
              <LiveRun
                key={run.id}
                run={run}
                onFrame={onFrame}
                input={
                  run.id === state.run?.id
                    ? terminal === undefined
                      ? hostInput
                      : terminal.input
                    : undefined
                }
              />,
            ],
      )}
    </PageFrame>
  );
}
