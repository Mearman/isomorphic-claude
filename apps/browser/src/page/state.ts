import type { LoadProgress, LoadResult } from "claude-runtime/latest/orchestrator.ts";
import {
  applyProgress,
  describeFailure,
  describeLoading,
  LOADING_START,
  sourceOf,
  type ChosenBundle,
  type LoadFailed,
  type Loading,
  type Source,
} from "./latest/source.ts";
import type { Files, FrameMessage, Output } from "claude-runtime/host/protocol.ts";
import {
  buildScenario,
  defaultCode,
  noCredential,
  defaultOptions,
  STARTING_FILES,
  validateOptions,
  type Credential,
  type CodeChoice,
  type Options,
  type RunScenario,
} from "claude-runtime/host/scenario.ts";
import { machineOf, memoryMachine, type MachineChoice } from "claude-runtime/host/machine.ts";
import { sessionIdOf } from "./output.ts";
import { recordedSince, recordIds } from "./session-records.ts";
import type { Snapshot } from "./persistence.ts";
import { TERMINAL_SIZE } from "./terminal-link.ts";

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
  readonly scenario: RunScenario;
  /** The Claude Code bundle the frame runs. */
  readonly bundle: ChosenBundle;
}

/** One session's own part of the page: what a run on it reads and writes. The session the page shows has these in `State` itself; every other is parked in `State.background`, its run still going. */
export interface Conversation {
  /** The name of the stored session this conversation reads and writes. */
  readonly name: string;
  readonly turns: readonly Turn[];
  readonly files: Files;
  readonly sessionId: string | null;
  readonly status: string;
  readonly run: Run | null;
  readonly terminalRun: number | null;
  readonly recording: State["recording"];
}

/** Everything the page shows. */
export interface State {
  /** The name of the stored session the shown conversation reads and writes. */
  readonly name: string;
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
  /** Which machine the next message's tools work on: the one in memory, or a sandbox agent with its port and token. Held here only, like the credential: it is never stored with the session and a reload clears it. */
  readonly machine: MachineChoice;
  /** The version control: which Claude Code version is loaded before the first message, from which registry and platform. */
  readonly code: CodeChoice;
  /** How far the loader has got while it works, or none. */
  readonly loading: Loading | null;
  /** The Claude Code messages run on, once it has loaded; changing a version setting clears it. */
  readonly source: Source | null;
  /** The loaded bundle to hand to the frames, set together with `source`. */
  readonly chosen: ChosenBundle | null;
  /** Why the chosen version could not be loaded, until another is chosen. */
  readonly failed: LoadFailed | null;
  readonly run: Run | null;
  /** Whether the next message starts Claude Code interactive, in a terminal, in place of printing one answer. */
  readonly interactive: boolean;
  /** Whether the next message runs in exact mode: the prompt and the typed flags are the CLI's whole argument list and the typed variables its only settings, with none of the page's own options, defaults or resumption. */
  readonly exact: boolean;
  /** The newest run that had a terminal, whose screen the page keeps until a new conversation; null when there is none. */
  readonly terminalRun: number | null;
  /** While an interactive run's conversation is still being read from its session records: the turns before the run and the records that were there; null otherwise. */
  readonly recording: {
    readonly turns: readonly Turn[];
    readonly earlier: ReadonlySet<string>;
  } | null;
  /** How many runs have started; each run's frame is a new process. */
  readonly runs: number;
  /** The sessions parked behind the one shown, each with its own run, which keeps going while another is shown. */
  readonly background: readonly Conversation[];
}

/** What can happen to the page. */
export type Action =
  | { readonly type: "draft"; readonly value: string }
  | { readonly type: "option"; readonly key: keyof Options; readonly value: string }
  | { readonly type: "credential"; readonly patch: Partial<Credential> }
  | { readonly type: "machine"; readonly patch: Partial<MachineChoice> }
  | { readonly type: "code-setting"; readonly patch: Partial<CodeChoice> }
  | { readonly type: "code-start" }
  | { readonly type: "code-progress"; readonly progress: LoadProgress }
  | { readonly type: "code-done"; readonly result: LoadResult }
  | { readonly type: "code-failed"; readonly failed: LoadFailed }
  | { readonly type: "send"; readonly origin: string; readonly session?: string | undefined }
  | { readonly type: "frame"; readonly message: FrameMessage; readonly run?: number }
  | { readonly type: "new-session"; readonly name: string }
  | { readonly type: "switch"; readonly index: number }
  | { readonly type: "files"; readonly files: Files }
  | { readonly type: "stop" }
  | { readonly type: "interactive"; readonly value: boolean }
  | { readonly type: "exact"; readonly value: boolean }
  | { readonly type: "reset" }
  | { readonly type: "restore"; readonly snapshot: Snapshot };

/** The prompt the draft holds before anyone types. */
export const DEFAULT_DRAFT = "Read /work/a.txt and tell me its second line.";
/** How many characters of the first error a final status shows. */
const ERROR_LIMIT = 160;

/** The state of a page that has not been used, on the Claude Code version the address names (the default choice without one). */
export function initialState({
  code = defaultCode,
  name = "default",
}: Readonly<{ code?: CodeChoice; name?: string }> = {}): State {
  return {
    name,
    turns: [],
    files: STARTING_FILES,
    sessionId: null,
    status: "idle",
    draft: DEFAULT_DRAFT,
    options: defaultOptions,
    credential: noCredential,
    machine: memoryMachine,
    code,
    loading: null,
    source: null,
    chosen: null,
    failed: null,
    run: null,
    interactive: false,
    exact: false,
    terminalRun: null,
    recording: null,
    runs: 0,
    background: [],
  };
}

/** The session the page shows, as a parked one. */
function conversationOf(state: State): Conversation {
  const { name, turns, files, sessionId, status, run, terminalRun, recording } = state;

  return { name, turns, files, sessionId, status, run, terminalRun, recording };
}

/** A fresh session called `name`: the starting files and no conversation to resume. */
const fresh = (name: string): Conversation => ({
  name,
  turns: [],
  files: STARTING_FILES,
  sessionId: null,
  status: "idle",
  run: null,
  terminalRun: null,
  recording: null,
});

/** Parks the session shown, running or not, and shows a fresh one stored under `name`, which no session of the page already has. */
function newSession(state: State, name: string): State {
  if (state.loading !== null) return state;
  if (state.name === name || state.background.some((parked) => parked.name === name)) return state;

  return { ...state, ...fresh(name), background: [...state.background, conversationOf(state)] };
}

/** Shows the parked session at `index` and parks the one shown in its place. */
function switchTo(state: State, index: number): State {
  const target = state.background[index];
  if (target === undefined) return state;

  return {
    ...state,
    ...target,
    background: state.background.map((parked, at) =>
      at === index ? conversationOf(state) : parked,
    ),
  };
}

/** Applies what a frame posted to the parked session whose run it came from; a message from a run that is not parked is ignored. */
function receiveParked(state: State, run: number, message: FrameMessage): State {
  const index = state.background.findIndex((parked) => parked.run?.id === run);
  const parked = state.background[index];
  if (parked === undefined) return state;
  const after = receive({ ...state, ...parked, background: [] }, message);

  return {
    ...state,
    background: state.background.map((one, at) => (at === index ? conversationOf(after) : one)),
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
  if (state.run !== null || state.loading !== null) return state;
  // An interactive run needs no first message: the person types at its terminal. In exact mode the typed flags may be the whole command, such as `--version`.
  if (prompt === "" && !state.interactive && !state.exact) return state;
  const checked = validateOptions(state.options, {
    credential: state.credential,
    exact: state.exact,
  });
  if (!checked.ok) return { ...state, status: checked.message };
  const machine = machineOf(state.machine, origin);
  if (typeof machine === "string") return { ...state, status: machine };
  const bundle = state.chosen;
  if (bundle === null) return state;
  const runs = state.runs + 1;

  return {
    ...state,
    turns: state.interactive
      ? state.turns
      : [...state.turns, { prompt, stdout: "", stderr: "", stopped: false }],
    terminalRun: state.interactive ? runs : null,
    recording: state.interactive ? { turns: state.turns, earlier: recordIds(state.files) } : null,
    draft: "",
    status: "running",
    runs,
    run: {
      id: runs,
      bundle,
      scenario: {
        ...buildScenario({
          prompt,
          options: checked.value,
          files: state.files,
          sessionId: state.sessionId,
          origin,
          exact: state.exact,
          ...(state.interactive ? { terminal: TERMINAL_SIZE } : {}),
        }),
        // A sandbox agent's files are its own, so the run does not use the session's.
        ...(machine === undefined ? (session === undefined ? {} : { session }) : { machine }),
      },
    },
  };
}

/** The state with the turns an interactive run has recorded so far, which a later message continues. Once the run is over, `files` is its last word and the records are read no more. */
function withRecorded(state: State, files: Readonly<Files>): State {
  const updated = { ...state, files };
  if (state.recording === null) return updated;
  const { turns, sessionId } = recordedSince(files, state.recording.earlier);

  return {
    ...updated,
    turns: [...state.recording.turns, ...turns],
    sessionId: sessionId ?? state.sessionId,
    recording: state.run === null ? null : state.recording,
  };
}

/** Takes what a frame posted: the output and files so far, and at the end the status. */
function receive(state: State, message: FrameMessage): State {
  // What a process writes to its terminal goes to the terminal, not into the page's state.
  if (state.run === null || message.type === "tty") return state;
  if (state.run.scenario.tty !== undefined) {
    const next =
      message.type === "progress"
        ? state
        : { ...state, status: finalStatus(message.exit, message.errors), run: null };

    // A run on a stored session reports no files: they are read from the session, and so are its records.
    return message.files === undefined ? next : withRecorded(next, message.files);
  }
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
  // A stopped interactive run keeps the turns it had recorded.
  if (state.run.scenario.tty !== undefined) {
    return withRecorded({ ...state, status: "stopped", run: null }, state.files);
  }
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

  return {
    ...state,
    files: STARTING_FILES,
    sessionId: null,
    turns: [],
    terminalRun: null,
    recording: null,
    status: "idle",
  };
}

/** Whether a message must wait for the loader: nothing has loaded the chosen version yet. */
export function needsCode(state: State): boolean {
  return state.chosen === null && state.loading === null;
}

/** A version setting changed: the bundle loaded for the old settings no longer applies, so the next message loads again. */
function codeSetting(state: State, patch: Partial<CodeChoice>): State {
  return {
    ...state,
    code: { ...state.code, ...patch },
    source: null,
    chosen: null,
    failed: null,
  };
}

/** The loader has started: the message that asked for it waits for it. */
function codeStart(state: State): State {
  return { ...state, loading: LOADING_START, failed: null, status: describeLoading(LOADING_START) };
}

/** The loader reported progress. A report after the loader was stopped is ignored. */
function codeProgress(state: State, progress: LoadProgress): State {
  if (state.loading === null) return state;
  const loading = applyProgress(state.loading, progress);

  return { ...state, loading, status: describeLoading(loading) };
}

/** The loader finished with a bundle. A result after the loader was stopped is ignored. */
function codeDone(state: State, result: LoadResult): State {
  if (state.loading === null) return state;
  const { source, chosen } = sourceOf(result);

  return { ...state, loading: null, source, chosen, failed: null, status: "idle" };
}

/** The chosen version could not be loaded, so there is nothing to run: the message is not sent and the status says why. A failure after the loader was stopped is ignored. */
function codeFailed(state: State, failed: LoadFailed): State {
  if (state.loading === null) return state;

  return { ...state, loading: null, failed, status: describeFailure(failed).slice(0, ERROR_LIMIT) };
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
    case "machine":
      return { ...state, machine: { ...state.machine, ...action.patch } };
    case "code-setting":
      return codeSetting(state, action.patch);
    case "code-start":
      return codeStart(state);
    case "code-progress":
      return codeProgress(state, action.progress);
    case "code-done":
      return codeDone(state, action.result);
    case "code-failed":
      return codeFailed(state, action.failed);
    case "send":
      return send(state, action.origin, action.session);
    case "frame":
      return action.run === undefined || action.run === state.run?.id
        ? receive(state, action.message)
        : receiveParked(state, action.run, action.message);
    case "new-session":
      return newSession(state, action.name);
    case "switch":
      return switchTo(state, action.index);
    case "files":
      return withRecorded(state, action.files);
    case "stop":
      return stop(state);
    case "interactive":
      return state.run !== null || state.loading !== null
        ? state
        : { ...state, interactive: action.value };
    case "exact":
      return state.run !== null || state.loading !== null
        ? state
        : { ...state, exact: action.value };
    case "reset":
      return reset(state);
    case "restore":
      return restore(state, action.snapshot);
    default:
      return action satisfies never;
  }
}
