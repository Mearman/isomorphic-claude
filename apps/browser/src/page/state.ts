import type { LoadProgress, LoadResult } from "claude-runtime/latest/orchestrator.ts";
import {
  applyProgress,
  describeLoading,
  LOADING_START,
  sourceOf,
  type ChosenBundle,
  type Loading,
  type Source,
} from "./latest/source.ts";
import type { Files, FrameMessage, Output, Scenario } from "claude-runtime/host/protocol.ts";
import {
  buildScenario,
  defaultLatest,
  noCredential,
  defaultOptions,
  STARTING_FILES,
  validateOptions,
  type Credential,
  type LatestSettings,
  type Options,
} from "claude-runtime/host/scenario.ts";
import { sessionIdOf } from "./output.ts";
import type { Snapshot } from "./persistence.ts";

/** One message sent and what the CLI wrote in answer. */
export interface Turn {
  readonly prompt: string;
  readonly stdout: string;
  readonly stderr: string;
  readonly stopped: boolean;
}

/** A process in flight: the frame that hosts it exists exactly as long as this does. */
export interface Run {
  readonly id: number;
  readonly scenario: Scenario;
  /** The latest bundle the frame runs, or none for the build-time bundle the server serves. */
  readonly bundle: ChosenBundle | null;
}

/** Everything the page shows. */
export interface State {
  readonly turns: readonly Turn[];
  /** The working files and the CLI's session records, kept between messages. */
  readonly files: Files;
  /** Set from the CLI's first output, so each next message resumes the same conversation. */
  readonly sessionId: string | null;
  readonly status: string;
  readonly draft: string;
  readonly options: Options;
  /** The key or token the next message runs with, or the gateway. Held here only: it is never stored with the session and a reload clears it. */
  readonly credential: Credential;
  /** The Latest control: whether the newest Claude Code is loaded before the first message, from which registry and platform. */
  readonly latest: LatestSettings;
  /** How far the loader has got while it works, or none. */
  readonly loading: Loading | null;
  /** The bundle messages run on, once the loader has decided; changing a Latest setting clears it. */
  readonly source: Source | null;
  /** The latest bundle to hand to the frames, when `source` is the latest one. */
  readonly chosen: ChosenBundle | null;
  readonly run: Run | null;
  /** How many runs have started; each run's frame is a new process. */
  readonly runs: number;
}

/** What can happen to the page. */
export type Action =
  | { readonly type: "draft"; readonly value: string }
  | { readonly type: "option"; readonly key: keyof Options; readonly value: string }
  | { readonly type: "credential"; readonly patch: Partial<Credential> }
  | { readonly type: "latest-setting"; readonly patch: Partial<LatestSettings> }
  | { readonly type: "latest-start" }
  | { readonly type: "latest-progress"; readonly progress: LoadProgress }
  | { readonly type: "latest-done"; readonly result: LoadResult }
  | { readonly type: "latest-failed"; readonly message: string }
  | { readonly type: "send"; readonly origin: string; readonly session?: string | undefined }
  | { readonly type: "frame"; readonly message: FrameMessage }
  | { readonly type: "files"; readonly files: Files }
  | { readonly type: "stop" }
  | { readonly type: "reset" }
  | { readonly type: "restore"; readonly snapshot: Snapshot };

/** The prompt the draft holds before anyone types. */
export const DEFAULT_DRAFT = "Read /work/a.txt and tell me its second line.";
/** How many characters of the first error a final status shows. */
const ERROR_LIMIT = 160;

/** The state of a page that has not been used. */
export function initialState(): State {
  return {
    turns: [],
    files: STARTING_FILES,
    sessionId: null,
    status: "idle",
    draft: DEFAULT_DRAFT,
    options: defaultOptions,
    credential: noCredential,
    latest: defaultLatest,
    loading: null,
    source: null,
    chosen: null,
    run: null,
    runs: 0,
  };
}

/** Replaces the output of the newest turn. */
function withOutput(turns: readonly Turn[], out: Readonly<Output>): Turn[] {
  return turns.map((turn, index) =>
    index === turns.length - 1 ? { ...turn, stdout: out.stdout, stderr: out.stderr } : turn,
  );
}

/** The status line a finished process leaves. */
function finalStatus(exit: number | null, errors: readonly string[]): string {
  const first = errors[0];
  const extra = first === undefined ? "" : ` (${first.slice(0, ERROR_LIMIT)})`;

  if (exit !== null) return `exit ${String(exit)}${extra}`;

  return first === undefined ? "no exit: the time limit passed" : `no exit${extra}`;
}

/** Starts a run for the draft, or says why it cannot start: nothing is sent for an empty draft or a run in flight, and a bad option leaves the draft where it is. */
function send(state: State, origin: string, session: string | undefined): State {
  const prompt = state.draft.trim();
  if (state.run !== null || state.loading !== null || prompt === "") return state;
  const checked = validateOptions(state.options, state.credential);
  if (!checked.ok) return { ...state, status: checked.message };
  const runs = state.runs + 1;

  return {
    ...state,
    turns: [...state.turns, { prompt, stdout: "", stderr: "", stopped: false }],
    draft: "",
    status: "running",
    runs,
    run: {
      id: runs,
      bundle: state.chosen,
      scenario: {
        ...buildScenario({
          prompt,
          options: checked.value,
          files: state.files,
          sessionId: state.sessionId,
          origin,
        }),
        ...(session === undefined ? {} : { session }),
      },
    },
  };
}

/** Takes what a frame posted: the output and files so far, and at the end the status. */
function receive(state: State, message: FrameMessage): State {
  if (state.run === null) return state;
  const updated = {
    ...state,
    sessionId: state.sessionId ?? sessionIdOf(message.out.stdout),
    files: message.files ?? state.files,
    turns: withOutput(state.turns, message.out),
  };

  return message.type === "progress"
    ? updated
    : { ...updated, status: finalStatus(message.exit, message.errors), run: null };
}

/** Ends the loader when it is working: the message that waited for it is not sent, and what the loader finishes with is ignored. Otherwise ends the run in flight. The frame goes with it, and the files from the last update stay. A session the stopped run itself began is dropped: the CLI had not saved a turn to resume, so the next message starts a new conversation. */
function stop(state: State): State {
  if (state.loading !== null) return { ...state, loading: null, status: "stopped" };
  if (state.run === null) return state;
  const resumed = state.run.scenario.args.includes("--resume");

  return {
    ...state,
    sessionId: resumed ? state.sessionId : null,
    turns: state.turns.map((turn, index) =>
      index === state.turns.length - 1 ? { ...turn, stopped: true } : turn,
    ),
    status: "stopped",
    run: null,
  };
}

/** Starts a new conversation: the starting files and no session to resume. */
function reset(state: State): State {
  if (state.run !== null || state.loading !== null) return state;

  return { ...state, files: STARTING_FILES, sessionId: null, turns: [], status: "idle" };
}

/** Whether a message must wait for the loader: latest mode is on and nothing has decided which bundle to run. */
export function needsLatest(state: State): boolean {
  return state.latest.enabled && state.source === null && state.loading === null;
}

/** A Latest setting changed: the bundle chosen for the old settings no longer applies, so the next message loads again. */
function latestSetting(state: State, patch: Partial<LatestSettings>): State {
  return {
    ...state,
    latest: { ...state.latest, ...patch },
    source: null,
    chosen: null,
  };
}

/** The loader has started: the message that asked for it waits for it. */
function latestStart(state: State): State {
  return { ...state, loading: LOADING_START, status: describeLoading(LOADING_START) };
}

/** The loader reported progress. A report after the loader was stopped is ignored. */
function latestProgress(state: State, progress: LoadProgress): State {
  if (state.loading === null) return state;
  const loading = applyProgress(state.loading, progress);

  return { ...state, loading, status: describeLoading(loading) };
}

/** The loader finished, with the latest bundle or the build-time one and why. A result after the loader was stopped is ignored. */
function latestDone(state: State, result: LoadResult): State {
  if (state.loading === null) return state;
  const { source, chosen } = sourceOf(result);

  return { ...state, loading: null, source, chosen, status: "idle" };
}

/** Not even the build-time bundle could be read, so there is nothing to run: the message is not sent and the status says why. */
function latestFailed(state: State, message: string): State {
  if (state.loading === null) return state;

  return { ...state, loading: null, status: `latest: ${message.slice(0, ERROR_LIMIT)}` };
}

/** What a stored session holds, taken in when the page opens it and whenever another tab writes it. Ignored while a run is in flight or the loader works: the run's own output is newer than what is stored. */
function restore(state: State, snapshot: Snapshot): State {
  if (state.run !== null || state.loading !== null) return state;

  return {
    ...state,
    files: Object.keys(snapshot.files).length === 0 ? STARTING_FILES : snapshot.files,
    turns: snapshot.turns,
    sessionId: snapshot.sessionId,
  };
}

/** Applies one action. A message from a frame whose run has ended is ignored. */
export function reduce(state: State, action: Action): State {
  switch (action.type) {
    case "draft":
      return { ...state, draft: action.value };
    case "option":
      return { ...state, options: { ...state.options, [action.key]: action.value } };
    case "credential":
      return { ...state, credential: { ...state.credential, ...action.patch } };
    case "latest-setting":
      return latestSetting(state, action.patch);
    case "latest-start":
      return latestStart(state);
    case "latest-progress":
      return latestProgress(state, action.progress);
    case "latest-done":
      return latestDone(state, action.result);
    case "latest-failed":
      return latestFailed(state, action.message);
    case "send":
      return send(state, action.origin, action.session);
    case "frame":
      return receive(state, action.message);
    case "files":
      return { ...state, files: action.files };
    case "stop":
      return stop(state);
    case "reset":
      return reset(state);
    case "restore":
      return restore(state, action.snapshot);
    default:
      return action satisfies never;
  }
}
