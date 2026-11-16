import type { Files, FrameMessage, Output, Scenario } from "./protocol.ts";
import {
  buildScenario,
  defaultOptions,
  STARTING_FILES,
  validateOptions,
  type Options,
} from "./scenario.ts";
import { sessionIdOf } from "./output.ts";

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
  readonly run: Run | null;
  /** How many runs have started; each run's frame is a new process. */
  readonly runs: number;
}

/** What can happen to the page. */
export type Action =
  | { readonly type: "draft"; readonly value: string }
  | { readonly type: "option"; readonly key: keyof Options; readonly value: string }
  | { readonly type: "send"; readonly origin: string }
  | { readonly type: "frame"; readonly message: FrameMessage }
  | { readonly type: "stop" }
  | { readonly type: "reset" };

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

  return exit === null ? `no exit: the time limit passed${extra}` : `exit ${String(exit)}${extra}`;
}

/** Starts a run for the draft, or says why it cannot start: nothing is sent for an empty draft or a run in flight, and a bad option leaves the draft where it is. */
function send(state: State, origin: string): State {
  const prompt = state.draft.trim();
  if (state.run !== null || prompt === "") return state;
  const checked = validateOptions(state.options);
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
      scenario: buildScenario({
        prompt,
        options: checked.value,
        files: state.files,
        sessionId: state.sessionId,
        origin,
      }),
    },
  };
}

/** Takes what a frame posted: the output and files so far, and at the end the status. */
function receive(state: State, message: FrameMessage): State {
  if (state.run === null) return state;
  const updated = {
    ...state,
    sessionId: state.sessionId ?? sessionIdOf(message.out.stdout),
    files: message.files,
    turns: withOutput(state.turns, message.out),
  };

  return message.type === "progress"
    ? updated
    : { ...updated, status: finalStatus(message.exit, message.errors), run: null };
}

/** Ends the run in flight. The frame goes with it, and the files from the last update stay. A session the stopped run itself began is dropped: the CLI had not saved a turn to resume, so the next message starts a new conversation. */
function stop(state: State): State {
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
  if (state.run !== null) return state;

  return { ...state, files: STARTING_FILES, sessionId: null, turns: [], status: "idle" };
}

/** Applies one action. A message from a frame whose run has ended is ignored. */
export function reduce(state: State, action: Action): State {
  switch (action.type) {
    case "draft":
      return { ...state, draft: action.value };
    case "option":
      return { ...state, options: { ...state.options, [action.key]: action.value } };
    case "send":
      return send(state, action.origin);
    case "frame":
      return receive(state, action.message);
    case "stop":
      return stop(state);
    case "reset":
      return reset(state);
    default:
      return action satisfies never;
  }
}
