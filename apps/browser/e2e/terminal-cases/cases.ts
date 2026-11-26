import type { Step, StepContext } from "claude-runtime/testing/mock-server.ts";
import { TERMINAL_SIZE } from "../../src/page/terminal-link.ts";
import { REPLY, type TerminalStep, type TerminalView } from "../terminal-run.ts";
import { ESC } from "./fingerprint.ts";
import { SIGN_IN_TERMINAL_CASES } from "./sign-in.ts";
import { STANDALONE_TERMINAL_CASES } from "./standalone.ts";
import type { TerminalCase } from "./types.ts";

/** How long the CLI's watcher is given to notice a skill written during the session. */
const SKILL_NOTICE_MS = 30_000;

/** What the background subagent of the goal case is asked, by which the mock knows its request. */
const HELD_SUBAGENT = "PROBE-HELD-SUBAGENT say hi";
/** How long that subagent's reply is held: past the shortest check-in interval, a minute. */
const SUBAGENT_HELD_MS = 75_000;
/** How long after the held reply the run waits before it exits, for the turn the reply starts. */
const GOAL_SETTLE_MS = 10_000;
/** How long the terminal is left out of focus: past the three minutes after which the CLI writes a recap. */
const AWAY_MS = 200_000;

/** How many lines the long reply has: several screens of them. */
const LONG_REPLY_LINES = 120;
/** A reply of numbered paragraphs, more than a screen holds, so the number on a line says how far a view has scrolled. */
const LONG_REPLY = Array.from(
  { length: LONG_REPLY_LINES },
  (_, index) => `line-${String(index).padStart(3, "0")}`,
).join("\n\n");
/** The wheel notches a scrolling case turns, and the number below which the first line then drawn shows that each moved several lines, not the one or two of the default speed. */
const SCROLL_NOTCHES = 5;
const SCROLLED_FAR_LINE = 90;

/** How long the model list is held: past the CLI's default timeout of three seconds. */
const MODEL_LIST_DELAY_MS = 6_000;
/** How long the prompt is left before the picker is opened, past the held list. */
const MODEL_LIST_WAIT_MS = MODEL_LIST_DELAY_MS + 3_000;
/** How long the MCP server's task takes to complete. */
const MCP_TASK_MS = 6_000;
/** The delay, in seconds, the model asks of the loop's one wakeup: the smallest the CLI accepts. */
const LOOP_DELAY_SECONDS = 60;
/** How long the loop case waits: past the wakeup, which fires at the next whole minute at or after its delay, and the iteration it starts. */
const LOOP_WAIT_MS = 135_000;

/** How long the screen reader mode is asked to wait before it writes a line, and how soon after a message the screen is read: before that wait has passed, and long after a reply is otherwise drawn. */
const PREPARK_MS = 5_000;
const BEFORE_PREPARK_MS = 2_500;
/** How long the first drawing is asked to be held, the longest the CLI accepts, and how long the terminal is watched: far longer than a start otherwise takes to draw its prompt. */
const HELD_DRAWING_MS = 600_000;
const HELD_WATCH_MS = 20_000;

/** A message sent at the prompt, the step most cases take. */
const MESSAGE: TerminalStep = { kind: "message", text: "hello from the page" };

/** Opens the fast mode dialog and reads it. */
const FAST_MODE: TerminalStep = {
  kind: "command",
  text: "/fast",
  waitFor: /Learn more: \S+fast-mode/u,
  capture: "fast",
};

/** Opens the model picker and reads it. */
const MODEL_PICKER: TerminalStep = {
  kind: "command",
  text: "/model",
  waitFor: /Select model/u,
  capture: "model",
};

/** Types the start of a slash command and reads the list of matching commands. */
function commandList(text: string, capture: string): TerminalStep {
  // The list is drawn below the prompt once it is complete: an indented command row, or the line saying none matches.
  return { kind: "type", text, waitFor: /^\s+(?:❯ )?\/\w|No commands match/mu, capture };
}

/** A plan that makes each of `calls` in turn, one per model turn, then finishes. */
function steps(...calls: readonly Step[]): (context: Readonly<StepContext>) => Step | undefined {
  return (context) => calls[context.results.length];
}

/** Whether the run wrote this control sequence (after the escape character). */
function wrote(view: Readonly<TerminalView>, sequence: string): boolean {
  return view.tty.includes(`${ESC}${sequence}`);
}

/** How many times the run wrote this control sequence (after the escape character). */
function countOf(view: Readonly<TerminalView>, sequence: string): number {
  return view.tty.split(`${ESC}${sequence}`).length - 1;
}

/** The lines of the startup logo: the first three lines of the screen at the prompt. */
function logo(view: Readonly<TerminalView>): string {
  return (view.screens["prompt"] ?? "").split("\n").slice(0, 3).join("\n");
}

/** The alternate screen buffer the fullscreen renderer switches to. */
const ALTERNATE_SCREEN = "[?1049h";
/** The mouse modes the fullscreen renderer turns on: clicks, drags, all motion. */
const MOUSE_CLICKS = "[?1000h";
const MOUSE_DRAGS = "[?1002h";
/** Synchronised output, DEC mode 2026. */
const SYNC_OUTPUT = "[?2026h";
/** An operating-system command that sets the window title. */
const WINDOW_TITLE = "]0;";
/** An OSC 8 hyperlink. */
const HYPERLINK = "]8;";
/** The prompt marks of a screen-reader rendering, OSC 133. */
const PROMPT_MARK = "]133;";
/** Inverse video, with which the renderer draws its own cursor. */
const INVERSE = "[7m";
/** Erase to the end of the line. */
const ERASE_LINE = "[K";
/** A 24-bit foreground colour. */
const TRUE_COLOUR = "[38;2;";
/** The foreground colour of a keyword in the syntax-highlighted diff of the default dark theme. */
const KEYWORD_COLOUR = "[38;5;81m";

/** A file the model writes and then edits, so a diff is drawn. */
const EDITED_FILE: readonly Step[] = [
  {
    tool: "Write",
    input: { file_path: "/work/h.ts", content: "const a = 1;\nconst b = 'x';\n" },
  },
  {
    tool: "Edit",
    input: { file_path: "/work/h.ts", old_string: "const a = 1;", new_string: "const a = 2;" },
  },
];

/** The aliases pointed at custom ids, so the picker shows the names and descriptions the variables give them. */
const ALIAS_MODELS =
  "ANTHROPIC_DEFAULT_FABLE_MODEL=probe-fable-id\nANTHROPIC_DEFAULT_HAIKU_MODEL=probe-haiku-id\nANTHROPIC_DEFAULT_OPUS_MODEL=probe-opus-id\nANTHROPIC_DEFAULT_SONNET_MODEL=probe-sonnet-id";

/** A tmux session as the CLI recognises one, with a terminal that reports 24-bit colour. */
const IN_TMUX = "TMUX=/tmp/tmux-1000/default,1,0\nCOLORTERM=truecolor";

/** The cases of the terminal effects script, each run in an interactive run at the page's terminal. */
export const TERMINAL_CASES: readonly TerminalCase[] = [
  {
    kind: "effect",
    covers: ["CLAUDE_AX_SCREEN_READER"],
    env: "CLAUDE_AX_SCREEN_READER=1",
    shows: (view) =>
      wrote(view, PROMPT_MARK) && !wrote(view, ALTERNATE_SCREEN)
        ? "screen-reader rendering: prompt marks and no alternate screen"
        : undefined,
  },
  {
    kind: "effect",
    covers: ["--ax-screen-reader"],
    flags: "--ax-screen-reader",
    shows: (view) =>
      wrote(view, PROMPT_MARK) && !wrote(view, ALTERNATE_SCREEN)
        ? "screen-reader rendering: prompt marks and no alternate screen"
        : undefined,
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN"],
    env: "CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1",
    shows: (view) =>
      !wrote(view, ALTERNATE_SCREEN) && !wrote(view, PROMPT_MARK)
        ? "the run drew in the main screen"
        : undefined,
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_NO_FLICKER"],
    env: "CLAUDE_CODE_NO_FLICKER=0",
    shows: (view) =>
      !wrote(view, ALTERNATE_SCREEN) && !wrote(view, PROMPT_MARK)
        ? "the fullscreen renderer was off"
        : undefined,
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_DISABLE_MOUSE"],
    env: "CLAUDE_CODE_DISABLE_MOUSE=1",
    shows: (view) =>
      wrote(view, ALTERNATE_SCREEN) && !wrote(view, MOUSE_CLICKS)
        ? "fullscreen with no mouse tracking"
        : undefined,
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_DISABLE_MOUSE_CLICKS"],
    env: "CLAUDE_CODE_DISABLE_MOUSE_CLICKS=1",
    shows: (view) =>
      wrote(view, MOUSE_CLICKS) && !wrote(view, MOUSE_DRAGS)
        ? "mouse tracking without click and drag reporting"
        : undefined,
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_DISABLE_TERMINAL_TITLE"],
    env: "CLAUDE_CODE_DISABLE_TERMINAL_TITLE=1",
    shows: (view) => (wrote(view, WINDOW_TITLE) ? undefined : "no window title was set"),
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_FORCE_SYNC_OUTPUT"],
    env: "CLAUDE_CODE_FORCE_SYNC_OUTPUT=1",
    shows: (view) => (wrote(view, SYNC_OUTPUT) ? "synchronised output was used" : undefined),
  },
  {
    kind: "effect",
    covers: ["FORCE_HYPERLINK"],
    env: "FORCE_HYPERLINK=0",
    shows: (view) =>
      wrote(view, WINDOW_TITLE) && !wrote(view, HYPERLINK)
        ? "no hyperlinks were written"
        : undefined,
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_ACCESSIBILITY"],
    env: "CLAUDE_CODE_ACCESSIBILITY=1",
    shows: (view) =>
      wrote(view, ALTERNATE_SCREEN) && !wrote(view, INVERSE)
        ? "the renderer drew no cursor of its own"
        : undefined,
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_NATIVE_CURSOR"],
    env: "CLAUDE_CODE_NATIVE_CURSOR=1",
    shows: (view) =>
      wrote(view, ALTERNATE_SCREEN) && !wrote(view, INVERSE)
        ? "the renderer drew no cursor of its own"
        : undefined,
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_ALT_SCREEN_FULL_REPAINT"],
    env: "CLAUDE_CODE_ALT_SCREEN_FULL_REPAINT=1",
    // A full repaint erases every row of the screen on each frame; an ordinary run erases only the rows that changed, a few dozen times in all.
    shows: (view) =>
      countOf(view, ERASE_LINE) > TERMINAL_SIZE.rows * 5
        ? `${String(countOf(view, ERASE_LINE))} line erases: every frame repainted`
        : undefined,
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_HIDE_CWD"],
    env: "CLAUDE_CODE_HIDE_CWD=1",
    shows: (view) =>
      logo(view).includes("Claude Code") && !logo(view).includes("/work")
        ? "the logo named no working directory"
        : undefined,
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_RESUME_HINT_COMMAND"],
    env: "CLAUDE_CODE_RESUME_HINT_COMMAND=probe-resume",
    shows: (view) =>
      view.screens["exit"]?.includes("probe-resume --resume") === true
        ? "the exit hint used the command"
        : undefined,
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION"],
    env: "CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=1",
    shows: (view) =>
      `${view.screens["first"] ?? ""}${view.screens["prompt"] ?? ""}`.includes('❯ Try "')
        ? "the prompt suggested a message"
        : undefined,
  },
  {
    kind: "effect",
    covers: ["DISABLE_LOGIN_COMMAND"],
    env: "DISABLE_LOGIN_COMMAND=1",
    steps: [commandList("/log", "commands")],
    shows: ({ screens }) =>
      screens["commands"]?.includes("/logout") === true &&
      !/\/login\s/u.test(screens["commands"] ?? "")
        ? "/login was not offered"
        : undefined,
  },
  {
    kind: "effect",
    covers: ["DISABLE_LOGOUT_COMMAND"],
    // Signed in, Claude Code offers /logout and not /login; the variable takes /logout away and, with nobody to sign out, leaves neither.
    signIn: true,
    env: "DISABLE_LOGOUT_COMMAND=1",
    steps: [commandList("/log", "commands")],
    shows: ({ screens }) =>
      screens["commands"] !== undefined && !screens["commands"].includes("/logout")
        ? "/logout was not offered to a signed-in run"
        : undefined,
  },
  {
    kind: "effect",
    covers: [
      "ANTHROPIC_CUSTOM_MODEL_OPTION",
      "ANTHROPIC_CUSTOM_MODEL_OPTION_NAME",
      "ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION",
    ],
    env: "ANTHROPIC_CUSTOM_MODEL_OPTION=probe-custom-id\nANTHROPIC_CUSTOM_MODEL_OPTION_NAME=PROBE-CUSTOM-NAME\nANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION=PROBE-CUSTOM-DESC",
    steps: [MODEL_PICKER],
    shows: ({ screens }) =>
      /PROBE-CUSTOM-NAME\s+PROBE-CUSTOM-DESC/u.test(screens["model"] ?? "")
        ? "the picker offered the custom model with its name and description"
        : undefined,
  },
  {
    kind: "effect",
    covers: [
      "ANTHROPIC_DEFAULT_FABLE_MODEL_NAME",
      "ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME",
      "ANTHROPIC_DEFAULT_HAIKU_MODEL_DESCRIPTION",
      "ANTHROPIC_DEFAULT_OPUS_MODEL_NAME",
      "ANTHROPIC_DEFAULT_OPUS_MODEL_DESCRIPTION",
      "ANTHROPIC_DEFAULT_SONNET_MODEL_NAME",
    ],
    given: ALIAS_MODELS,
    env: `ANTHROPIC_DEFAULT_FABLE_MODEL_NAME=PROBE-FABLE-NAME\nANTHROPIC_DEFAULT_HAIKU_MODEL_NAME=PROBE-HAIKU-NAME\nANTHROPIC_DEFAULT_HAIKU_MODEL_DESCRIPTION=PROBE-HAIKU-DESC\nANTHROPIC_DEFAULT_OPUS_MODEL_NAME=PROBE-OPUS-NAME\nANTHROPIC_DEFAULT_OPUS_MODEL_DESCRIPTION=PROBE-OPUS-DESC\nANTHROPIC_DEFAULT_SONNET_MODEL_NAME=PROBE-SONNET-NAME`,
    steps: [MODEL_PICKER],
    shows: ({ screens }: Readonly<TerminalView>): string | undefined => {
      const picker = screens["model"] ?? "";

      return [
        /PROBE-OPUS-NAME\s+PROBE-OPUS-DESC/u,
        /PROBE-FABLE-NAME/u,
        /PROBE-SONNET-NAME/u,
        /PROBE-HAIKU-NAME\s+PROBE-HAIKU-DESC/u,
      ].every((row) => row.test(picker))
        ? "the picker labelled each alias with its name and description"
        : undefined;
    },
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_TMUX_TRUECOLOR"],
    given: IN_TMUX,
    env: "CLAUDE_CODE_TMUX_TRUECOLOR=1",
    shows: (view) => (wrote(view, TRUE_COLOUR) ? "24-bit colour inside tmux" : undefined),
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_SYNTAX_HIGHLIGHT"],
    env: "CLAUDE_CODE_SYNTAX_HIGHLIGHT=0",
    plan: steps(...EDITED_FILE),
    shows: (view) =>
      view.tty.includes("h.ts") && !wrote(view, KEYWORD_COLOUR)
        ? "the diff was drawn without keyword colours"
        : undefined,
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_BS_AS_CTRL_BACKSPACE"],
    env: "CLAUDE_CODE_BS_AS_CTRL_BACKSPACE=1",
    // Ctrl+Backspace sends the backspace byte, which deletes one character unless the variable reads it as Ctrl+Backspace.
    steps: [
      {
        kind: "keys",
        text: "alpha beta",
        keys: ["Control+Backspace"],
        waitFor: /❯\s+alpha\s+(?:beta?|bet)?\s*$/mu,
        capture: "typed",
      },
    ],
    shows: ({ screens }) =>
      /❯\s+alpha\s*$/mu.test(screens["typed"] ?? "") ? "the key deleted the word" : undefined,
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING"],
    env: "CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING=1",
    plan: steps(...EDITED_FILE),
    steps: [MESSAGE, { kind: "command", text: "/rewind", waitFor: /Rewind/u, capture: "rewind" }],
    shows: ({ screens }) =>
      screens["rewind"]?.includes("Restore the conversation") === true &&
      !screens["rewind"].includes("code and/or")
        ? "rewind offered the conversation and no code"
        : undefined,
  },
  {
    kind: "effect",
    covers: ["--allow-dangerously-skip-permissions"],
    flags: "--allow-dangerously-skip-permissions",
    shows: ({ screens }) =>
      screens["first"]?.includes("Bypass Permissions mode") === true
        ? "the run asked to accept Bypass Permissions mode"
        : undefined,
  },
  {
    kind: "effect",
    covers: ["--from-pr"],
    flags: "--from-pr 1",
    stopAt: /Resume session/u,
    shows: ({ screens }) =>
      screens["first"]?.includes("Resume session") === true
        ? "the run opened the session picker"
        : undefined,
  },
  {
    kind: "failure",
    // The presented standalone executable passes Code Mode's native-build check; the run fails the further check that only Code Mode needs.
    title: "code mode is not available in the page",
    env: { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1" },
    shows:
      /Code Mode \(experimental\) isn't available: this version of Claude Code didn't pass a check that\s+only Code Mode needs/u,
  },
  {
    kind: "failure",
    title: "development channels are ignored",
    flags: { "--dangerously-load-development-channels": "server:probe" },
    shows: /--dangerously-load-development-channels ignored/u,
  },
  {
    kind: "failure",
    title: "teleport cannot load cloud sessions",
    flags: { "--teleport": "" },
    stopAt: /Couldn't load cloud sessions/u,
    shows: /Cloud sessions need a claude\.ai sign-in/u,
  },
  ...STANDALONE_TERMINAL_CASES,
  {
    kind: "failure",
    title: "--tmux ends the run before the prompt",
    flags: { "--tmux": "" },
    exits: true,
    shows: /^exit 1/u,
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_ENABLE_SHARE_BUNDLE"],
    // Non-essential traffic is what turns /share off.
    given: "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=\nDISABLE_TELEMETRY=",
    env: "CLAUDE_CODE_ENABLE_SHARE_BUNDLE=1",
    // With the variable /share opens the feedback dialog and offers to share the whole conversation; without it the command is disabled while non-essential traffic is off, and nothing opens.
    steps: [
      {
        kind: "command",
        text: "/share",
        waitFor: /Describe the issue|disabled/iu,
        capture: "commands",
      },
    ],
    shows: ({ screens }) =>
      (screens["commands"] ?? "").includes("Describe the issue")
        ? "/share opened the feedback dialog"
        : undefined,
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY"],
    // The survey is forced to show after a reply; with the variable no survey question is drawn, without it the question is.
    given:
      "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=\nDISABLE_TELEMETRY=\nCLAUDE_FORCE_DISPLAY_SURVEY=1",
    env: "CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY=1",
    steps: [{ kind: "glance", text: "hello", ms: 6000, capture: "after" }],
    shows: ({ screens }) =>
      screens["after"] !== undefined && !screens["after"].includes("How is Claude doing")
        ? "no survey question was drawn after the reply"
        : undefined,
  },
  {
    kind: "effect",
    covers: [
      "ANTHROPIC_DEFAULT_FABLE_MODEL_DESCRIPTION",
      "ANTHROPIC_DEFAULT_SONNET_MODEL_DESCRIPTION",
    ],
    given: ALIAS_MODELS,
    env: "ANTHROPIC_DEFAULT_FABLE_MODEL_DESCRIPTION=PROBE-FABLE-DESC\nANTHROPIC_DEFAULT_SONNET_MODEL_DESCRIPTION=PROBE-SONNET-DESC",
    steps: [MODEL_PICKER],
    shows: ({ screens }: Readonly<TerminalView>): string | undefined => {
      const picker = screens["model"] ?? "";

      return picker.includes("PROBE-FABLE-DESC") && picker.includes("PROBE-SONNET-DESC")
        ? "the picker described both aliases"
        : undefined;
    },
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_FORCE_STRIKETHROUGH"],
    // A reply with markdown strikethrough keeps its tilde markers on a terminal the CLI does not know to support it.
    mock: { reply: "before ~~struck-words~~ after" },
    env: "CLAUDE_CODE_FORCE_STRIKETHROUGH=1",
    steps: [
      { kind: "send", text: "hello from the page", waitFor: /before .*after/u, capture: "reply" },
    ],
    shows: ({ screens }) =>
      screens["reply"]?.includes("before struck-words after") === true
        ? "the struck words were drawn without their markers"
        : undefined,
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_SUBAGENT_HISTORY"],
    // After a subagent has ended, the panel of background work keeps a row for reopening earlier ones unless the variable is 0.
    env: "CLAUDE_CODE_SUBAGENT_HISTORY=0",
    plan: ({ toolNames, results }: Readonly<StepContext>): Step | undefined =>
      toolNames.includes("Agent") && results.length === 0
        ? {
            tool: "Agent",
            input: { description: "probe", prompt: "say hi", subagent_type: "general-purpose" },
          }
        : undefined,
    steps: [MESSAGE, { kind: "command", text: "/tasks", waitFor: /Completed/u, capture: "tasks" }],
    // The subagent runs in the background, so the run may still hold work that `/exit` asks about.
    stops: true,
    shows: ({ screens }) =>
      screens["tasks"]?.includes("Completed") === true &&
      !screens["tasks"].includes("Earlier in this session")
        ? "the panel offered no earlier subagents"
        : undefined,
  },
  {
    kind: "effect",
    covers: ["DISABLE_FEEDBACK_COMMAND"],
    // The page switches non-essential traffic off, which disables the command too; the command then names the variable that disabled it.
    env: "DISABLE_FEEDBACK_COMMAND=1",
    steps: [
      MESSAGE,
      { kind: "command", text: "/feedback", waitFor: /has been disabled/u, capture: "feedback" },
    ],
    shows: ({ screens }) =>
      /disabled\s+via\s+the\s+DISABLE_FEEDBACK_COMMAND/u.test(screens["feedback"] ?? "")
        ? "the command was disabled by the variable"
        : undefined,
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_SCROLL_SPEED"],
    // The wheel scrolls the fullscreen renderer's own view, so the first line drawn says how far the notches moved it.
    given: "CLAUDE_CODE_NO_FLICKER=1",
    env: "CLAUDE_CODE_SCROLL_SPEED=15",
    mock: { reply: LONG_REPLY },
    steps: [
      {
        kind: "send",
        text: "hello from the page",
        waitFor: new RegExp(`line-${String(LONG_REPLY_LINES - 1)}`, "u"),
        capture: "reply",
        then: [],
      },
      { kind: "wheel", notches: -SCROLL_NOTCHES, capture: "scrolled" },
    ],
    shows: ({ screens }: Readonly<TerminalView>): string | undefined => {
      const first = /line-(\d+)/u.exec(screens["scrolled"] ?? "")?.[1];

      return first !== undefined && Number(first) < SCROLLED_FAR_LINE
        ? `the wheel scrolled back to line ${first}`
        : undefined;
    },
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_GATEWAY_MODEL_DISCOVERY_TIMEOUT_MS"],
    // The gateway's model list is held past the default timeout, so the picker holds its models only when the variable allows longer.
    given: "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1",
    env: "CLAUDE_CODE_GATEWAY_MODEL_DISCOVERY_TIMEOUT_MS=30000",
    mock: { models: { ids: ["claude-probe-model"], delayMs: MODEL_LIST_DELAY_MS } },
    steps: [{ kind: "pause", ms: MODEL_LIST_WAIT_MS }, MODEL_PICKER],
    shows: ({ screens }) =>
      screens["model"]?.includes("claude-probe-model (mock)") === true
        ? "the picker offered the model of a list that arrived late"
        : undefined,
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_DISABLE_MCP_TASK_BACKGROUND"],
    // An MCP server of the tasks extension answers the call with a task, which an interactive session moves to the background unless told to wait for its result.
    env: "CLAUDE_CODE_DISABLE_MCP_TASK_BACKGROUND=1",
    givenFlags: `--mcp-config '{"mcpServers":{"probe":{"type":"http","url":"{mock}/mcp"}}}' --allowedTools mcp__probe__job`,
    mock: {
      mcp: {
        tasks: true,
        tools: [
          { name: "job", description: "Runs a job.", output: "job-finished", taskMs: MCP_TASK_MS },
        ],
      },
    },
    plan: ({ toolNames, results }: Readonly<StepContext>): Step | undefined => {
      if (!toolNames.includes("mcp__probe__job")) {
        return results.length === 0
          ? { tool: "ToolSearch", input: { query: "select:mcp__probe__job" } }
          : undefined;
      }

      return results.every((result) => result.text.includes("tool_reference"))
        ? { tool: "mcp__probe__job", input: {} }
        : undefined;
    },
    steps: [MESSAGE],
    stops: true,
    shows: ({ requests }) =>
      requests.some((request) => request.result?.includes("job-finished") === true)
        ? "the call returned the task's result to the same turn"
        : undefined,
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_LOOP_KEEPALIVE"],
    // The first iteration of a self-paced loop schedules one wakeup and the second schedules nothing; the keepalive then schedules another, which Escape at the idle prompt cancels with a notice.
    env: "CLAUDE_CODE_LOOP_KEEPALIVE=1",
    plan: ({ toolNames, results }: Readonly<StepContext>): Step | undefined =>
      toolNames.includes("ScheduleWakeup") && results.length === 0
        ? {
            tool: "ScheduleWakeup",
            input: { delaySeconds: LOOP_DELAY_SECONDS, reason: "probe", prompt: "/loop check" },
          }
        : undefined,
    steps: [
      { kind: "send", text: "/loop check", waitFor: REPLY, capture: "first", then: [] },
      { kind: "pause", ms: LOOP_WAIT_MS },
      { kind: "keys", text: "", keys: ["Escape"], waitFor: REPLY, capture: "escaped" },
    ],
    stops: true,
    shows: ({ screens }) =>
      screens["escaped"]?.includes("Pending wakeup cancelled") === true
        ? "a wakeup was pending after an iteration that scheduled none"
        : undefined,
  },
  {
    kind: "effect",
    covers: ["IS_DEMO"],
    // A configuration directory of the case's own makes the run a first start, which asks for a theme unless in demo mode, and leaves the page's own configuration as it was.
    given: "CLAUDE_CONFIG_DIR=/work/first-start",
    env: "IS_DEMO=1",
    // Demo mode skips the step of the first start that approves the API key, so no message is sent.
    steps: [],
    shows: ({ screens }) =>
      screens["first"]?.includes("Choose the text style") === false
        ? "the first start asked for no theme"
        : undefined,
  },
  {
    kind: "effect",
    covers: ["CLAUDE_AX_PREPARK_MS"],
    // In screen reader mode each new line waits this long before it is written, so the reply is not yet on the screen soon after the message.
    givenFlags: "--ax-screen-reader",
    env: `CLAUDE_AX_PREPARK_MS=${String(PREPARK_MS)}`,
    steps: [
      { kind: "glance", text: "hello from the page", ms: BEFORE_PREPARK_MS, capture: "glance" },
    ],
    shows: ({ screens }) =>
      screens["glance"] !== undefined && !screens["glance"].includes("scripted-reply-ok")
        ? "the reply was still held back"
        : undefined,
  },
  {
    kind: "effect",
    covers: ["CLAUDE_AX_STARTUP_QUIET_MS"],
    // In screen reader mode the first drawing of the interface is held this long unless a key is pressed.
    givenFlags: "--ax-screen-reader",
    env: `CLAUDE_AX_STARTUP_QUIET_MS=${String(HELD_DRAWING_MS)}`,
    heldMs: HELD_WATCH_MS,
    shows: ({ screens }) =>
      screens["first"]?.trim() === "" ? "nothing was drawn while the start was held" : undefined,
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_DISABLE_VIRTUAL_SCROLL"],
    // The fullscreen renderer's virtual scroll keeps the prompt a reply answers at the top of the view once it has scrolled away; with every message rendered it does not.
    given: "CLAUDE_CODE_NO_FLICKER=1",
    env: "CLAUDE_CODE_DISABLE_VIRTUAL_SCROLL=1",
    mock: { reply: LONG_REPLY },
    steps: [
      {
        kind: "send",
        text: "hello from the page",
        waitFor: new RegExp(`line-${String(LONG_REPLY_LINES - 1)}`, "u"),
        capture: "reply",
        then: [],
      },
      { kind: "wheel", notches: -SCROLL_NOTCHES, capture: "scrolled" },
    ],
    shows: ({ screens }: Readonly<TerminalView>): string | undefined => {
      const scrolled = screens["scrolled"] ?? "";

      return /line-\d+/u.test(scrolled) && !scrolled.includes("hello from the page")
        ? "the scrolled view kept no heading of the prompt"
        : undefined;
    },
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_FORCE_SESSION_PERSISTENCE"],
    // An interactive session that inherits the marker of being started from inside another saves no transcript unless persistence is forced.
    given: "CLAUDE_CODE_CHILD_SESSION=1\nCLAUDECODE=1",
    env: "CLAUDE_CODE_FORCE_SESSION_PERSISTENCE=1",
    plan: steps({
      tool: "Bash",
      input: { command: "ls /home/user/.claude/projects/-work; true", description: "probe" },
    }),
    shows: ({ requests }) =>
      requests.some((request) => request.result?.includes(".jsonl") === true)
        ? "the nested session's transcript was written"
        : undefined,
  },
  {
    kind: "effect",
    covers: ["DISABLE_COST_WARNINGS"],
    // A preparing message writes the configuration file, saying that the signed-in account is an organisation's administrator and keeping the first start done, which a file without that would undo. The CLI warns such an account once a session has cost more than a few dollars; the mock reports usage that costs more in one reply.
    setup: steps({
      tool: "Bash",
      input: {
        command: `printf '%s' '{"hasCompletedOnboarding":true,"theme":"dark","oauthAccount":{"organizationRole":"admin","workspaceRole":"workspace_admin"}}' > /home/user/.claude.json`,
        description: "probe",
      },
    }),
    mock: { inputTokens: 3_000_000 },
    env: "DISABLE_COST_WARNINGS=1",
    steps: [{ kind: "send", text: "hello from the page", waitFor: REPLY, capture: "after" }],
    shows: ({ screens }) =>
      screens["after"]?.includes("scripted-reply-ok") === true &&
      !screens["after"].includes("on the Anthropic API this session")
        ? "no cost warning followed the costly reply"
        : undefined,
  },
  {
    kind: "limit",
    // Each of these acts on rendering, timing or a notice that an interactive run on the page does not draw differently.
    title: "interface settings with nothing drawn differently",
    env: {
      CLAUDE_CLIENT_PRESENCE_FILE: "/work/presence",
      CLAUDE_CODE_FORCE_TERMINAL_IMAGES: "1",
      CLAUDE_CODE_NONBLOCKING_STDOUT: "1",
      CLAUDE_CODE_YOU_SHOULD_KNOW_DEBUG: "1",
    },
  },
  {
    // Each of these acts on a cloud session or a sign-in the interactive run on the page does not have either.
    title: "session, host and account settings",
    kind: "limit",
    env: {
      CLAUDE_CODE_ARTIFACT_COMMENTS: "1",
      CLAUDE_CODE_BRIDGE_SESSION_ID: "probe-bridge",
      CLAUDE_CODE_DISABLE_ARTIFACT: "1",
      CLAUDE_CODE_DISABLE_CFC_PROMPT: "1",
      CLAUDE_CODE_DISABLE_NOTIFICATION_PRESENCE_CHECK: "1",
      CLAUDE_CODE_PROCESS_WRAPPER: "/usr/bin/env",
      CLAUDE_CODE_ENABLE_TELEMETRY: "1",
      CLAUDE_CODE_SYNC_SKILLS_INSTALL_TIMEOUT_MS: "100",
      CLAUDE_CODE_WARN_MEMORY_FREE_GIB: "100000",
      CLAUDE_REMOTE_CONTROL_SESSION_NAME_PREFIX: "probe",
    },
    flags: { "--remote-control": "", "--remote-control-session-name-prefix": "probe" },
  },
  {
    kind: "limit",
    // The commands these remove are not offered in the page's interactive run with or without them.
    title: "slash command settings",
    env: {
      CLAUDE_CODE_DISABLE_SHIP: "1",
      CLAUDE_CODE_DISABLE_ULTRAREVIEW_TRUST_CHECK: "1",
      DISABLE_EXTRA_USAGE_COMMAND: "1",
      DISABLE_UPGRADE_COMMAND: "1",
    },
    given: {
      steps: [
        commandList("/upg", "upgrade"),
        commandList("/install-g", "install-github-app"),
        commandList("/extra", "extra-usage"),
        commandList("/shi", "ship"),
        commandList("/ultrar", "ultrareview"),
        commandList("/bug", "bug"),
      ],
    },
  },
  {
    kind: "limit",
    // A Bash step that removes a file in an inline shell is drawn the same with this.
    title: "inline removal prompt",
    env: { CLAUDE_CODE_STRICT_INLINE_SHELL_RM_PROMPT: "1" },
    given: {
      plan: steps(
        { tool: "Bash", input: { command: "echo more >> /work/a.txt", description: "probe" } },
        { tool: "Bash", input: { command: "sh -c 'rm -f /work/none-1'", description: "probe" } },
      ),
    },
  },
  {
    kind: "limit",
    // A skill written into the project during a session is offered at a later prompt, once the CLI has had time to notice it, with the plugin directory watch on or off. Read too soon it is offered in neither run or only one, so both wait.
    title: "skill directory watching across prompts",
    env: { CLAUDE_CODE_PLUGIN_DIR_WATCH: "0" },
    given: {
      plan: steps({
        tool: "Bash",
        input: {
          command:
            "mkdir -p /work/.claude/skills/probe-watch && printf -- '---\\nname: probe-watch\\ndescription: probe\\n---\\nbody\\n' > /work/.claude/skills/probe-watch/SKILL.md",
          description: "probe",
        },
      }),
      // Writing under the project's .claude directory asks for approval, which the first answer gives.
      steps: [
        {
          kind: "send",
          text: "hello from the page",
          waitFor: /Do you want to proceed/u,
          capture: "approval",
          then: ["Enter"],
          thenWaitFor: /scripted-tools-done/u,
        },
        { kind: "pause", ms: SKILL_NOTICE_MS },
        commandList("/probe-w", "skill"),
      ],
    },
  },
  {
    kind: "effect",
    covers: ["DISABLE_INSTALL_GITHUB_APP_COMMAND"],
    // A run that addresses the Anthropic API with a key offers /install-github-app; a gateway run does not.
    firstParty: true,
    env: "DISABLE_INSTALL_GITHUB_APP_COMMAND=1",
    steps: [commandList("/install-g", "install")],
    shows: ({ screens }) =>
      (screens["install"] ?? "").includes('No commands match "/install-g"')
        ? "/install-github-app not offered"
        : undefined,
  },
  ...(
    ["CLAUDE_CODE_SKIP_FAST_MODE_ORG_CHECK", "CLAUDE_CODE_SKIP_FAST_MODE_NETWORK_ERRORS"] as const
  ).map((name): TerminalCase => ({
    kind: "effect",
    covers: [name],
    // A run that addresses the Anthropic API with a key checks that the organisation allows fast mode; the shims cannot make that check's request, so without either of these /fast says fast mode is unavailable.
    firstParty: true,
    env: `${name}=1`,
    steps: [FAST_MODE],
    shows: ({ screens }) =>
      /Fast mode\s+OFF/u.test(screens["fast"] ?? "") ? "fast mode offered" : undefined,
  })),
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_GOAL_CHECKIN_MINUTES"],
    // With a goal set and a background subagent whose reply is held past the shortest interval, a minute, the CLI wakes the idle session to check on it; by default it waits half an hour.
    env: "CLAUDE_CODE_GOAL_CHECKIN_MINUTES=1",
    plan: ({ toolNames, results }) =>
      toolNames.includes("Agent") && results.length === 0
        ? {
            tool: "Agent",
            input: {
              description: "probe",
              prompt: HELD_SUBAGENT,
              subagent_type: "general-purpose",
              run_in_background: true,
            },
          }
        : undefined,
    mock: {
      fault: (_attempt, request) =>
        request.messageText.includes(HELD_SUBAGENT) ? { stallMs: SUBAGENT_HELD_MS } : undefined,
    },
    steps: [
      { kind: "message", text: "/goal finish the probe" },
      { kind: "pause", ms: SUBAGENT_HELD_MS + GOAL_SETTLE_MS },
    ],
    // The goal stays unmet, so the session goes on working towards it.
    stops: true,
    shows: ({ requests }) =>
      requests.some((request) => request.messageText.includes("Goal check-in"))
        ? "the idle session was woken to check on the goal"
        : undefined,
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_ENABLE_AWAY_SUMMARY"],
    // Recaps are switched off in the settings, so only the variable brings one: after three messages the terminal loses the focus for longer than the three minutes the CLI waits.
    givenFlags: `--settings '{"awaySummaryEnabled":false}'`,
    env: "CLAUDE_CODE_ENABLE_AWAY_SUMMARY=1",
    steps: [MESSAGE, MESSAGE, MESSAGE, { kind: "away", ms: AWAY_MS, capture: "away" }],
    shows: ({ screens }) =>
      screens["away"]?.includes("recap:") === true
        ? "a recap was written while the terminal was out of focus"
        : undefined,
  },
  ...SIGN_IN_TERMINAL_CASES,
];
