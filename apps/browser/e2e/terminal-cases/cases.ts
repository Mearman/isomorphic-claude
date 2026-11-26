import type { Step, StepContext } from "claude-runtime/testing/mock-server.ts";
import { SIGNED_IN_TOKEN } from "../effect-cases/types.ts";
import { TERMINAL_SIZE } from "../../src/page/terminal-link.ts";
import { REPLY, type TerminalStep, type TerminalView } from "../terminal-run.ts";
import { ESC } from "./fingerprint.ts";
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

/** The MCP server the OAuth cases sign in to: one tool, guarded by an OAuth sign-in on the mock. */
const OAUTH_MCP = {
  tools: [{ name: "probe_tool", description: "A tool behind a sign-in.", output: "signed-in-ok" }],
  oauth: { accessToken: "mock-mcp-access-token" },
};

/** The callback ports the OAuth cases name: free ports above the ephemeral range's start that nothing else in the scripts takes. */
const ENV_CALLBACK_PORT = 45_681;
const FLAG_CALLBACK_PORT = 45_682;

/** Signs in to the configured MCP server from /mcp: the server's view, Authenticate, then the browser's part of the sign-in. */
const SIGN_IN_TO_MCP: TerminalStep = {
  kind: "follow",
  text: "/mcp",
  keys: ["Enter", "Enter", "Enter"],
  shows: /Waiting for you to sign in/u,
  link: /(http:\/\/127\.0\.0\.1:\d+\/mcp-oauth\/authorize\?\S+)/u,
  waitFor: /✘|✔|Authenticated|connected/u,
  capture: "signed-in",
};

/** What the OAuth cases see: the sign-in asked to be sent back to the CLI on `port`, and the CLI's own listener there answered the redirect through the page server's loopback bridge. */
function signedInAt(
  { requests, screens }: Readonly<TerminalView>,
  port: number,
): string | undefined {
  const asked = requests.find((request) => request.url.includes("/mcp-oauth/authorize"));
  const backTo =
    asked === undefined
      ? undefined
      : new URL(asked.url, "http://mock").searchParams.get("redirect_uri");

  return backTo === `http://localhost:${String(port)}/callback` &&
    (screens["signed-in-callback"] ?? "").startsWith("answered")
    ? `the sign-in came back to the CLI's listener on ${String(port)}`
    : undefined;
}

/** What `claude auth login` asks once it has printed the address to sign in at. */
export const SIGN_IN_PROMPT = /Paste code here if prompted/u;

/** A screen's text with the line breaks the terminal put where a long line wrapped taken out, so an address that wrapped reads whole. */
function unwrapped(screen: string): string {
  return screen.replaceAll("\n", "");
}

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
    env: "DISABLE_LOGOUT_COMMAND=1",
    steps: [commandList("/log", "commands")],
    shows: ({ screens }) =>
      /\/login\s/u.test(screens["commands"] ?? "") &&
      screens["commands"]?.includes("/logout") !== true
        ? "/logout was not offered"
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
    title: "code mode is not available in the page",
    env: { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1" },
    shows: /Code Mode \(experimental\) isn't available/u,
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
  {
    kind: "failure",
    title: "--tmux ends the run before the prompt",
    flags: { "--tmux": "" },
    exits: true,
    shows: /^exit 1/u,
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
      CLAUDE_AX_PREPARK_MS: "50",
      CLAUDE_AX_STARTUP_QUIET_MS: "50",
      CLAUDE_CLIENT_PRESENCE_FILE: "/work/presence",
      CLAUDE_CODE_DISABLE_VIRTUAL_SCROLL: "1",
      CLAUDE_CODE_FORCE_TERMINAL_IMAGES: "1",
      CLAUDE_CODE_LOOP_KEEPALIVE: "1",
      CLAUDE_CODE_NONBLOCKING_STDOUT: "1",
      CLAUDE_CODE_SCROLL_SPEED: "3",
      CLAUDE_CODE_YOU_SHOULD_KNOW_DEBUG: "1",
      CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: "1",
      DISABLE_INSTALLATION_CHECKS: "1",
      IS_DEMO: "1",
    },
  },
  {
    // Each of these acts on a cloud session, an SDK host, a background supervisor or a sign-in the interactive run on the page does not have either.
    title: "session, host and account settings",
    kind: "limit",
    env: {
      CLAUDE_AGENT_SDK_MCP_NO_PREFIX: "1",
      CLAUDE_CODE_ARTIFACT_COMMENTS: "1",
      CLAUDE_CODE_BRIDGE_SESSION_ID: "probe-bridge",
      CLAUDE_CODE_DISABLE_ARTIFACT: "1",
      CLAUDE_CODE_DISABLE_BG_EXIT_HANDOFF: "1",
      CLAUDE_CODE_DISABLE_BG_STABLE_PATH: "1",
      CLAUDE_CODE_DISABLE_CFC_PROMPT: "1",
      CLAUDE_CODE_DISABLE_MCP_TASK_BACKGROUND: "1",
      CLAUDE_CODE_DISABLE_NOTIFICATION_PRESENCE_CHECK: "1",
      CLAUDE_CODE_EXIT_AFTER_STOP_DELAY: "100",
      CLAUDE_CODE_PROCESS_WRAPPER: "/usr/bin/env",
      CLAUDE_CODE_SUBAGENT_HISTORY: "1",
      CLAUDE_CODE_SYNC_SKILLS_INSTALL_TIMEOUT_MS: "100",
      CLAUDE_CODE_WARN_MEMORY_FREE_GIB: "100000",
      CLAUDE_REMOTE_CONTROL_SESSION_NAME_PREFIX: "probe",
    },
    flags: { "--remote-control": "", "--remote-control-session-name-prefix": "probe" },
  },
  {
    kind: "limit",
    // The commands these remove are not offered in the page's interactive run with or without them, and /feedback and /bug stay offered.
    title: "slash command settings",
    env: {
      CLAUDE_CODE_DISABLE_SHIP: "1",
      CLAUDE_CODE_DISABLE_ULTRAREVIEW_TRUST_CHECK: "1",
      CLAUDE_CODE_ENABLE_SHARE_BUNDLE: "1",
      DISABLE_EXTRA_USAGE_COMMAND: "1",
      DISABLE_FEEDBACK_COMMAND: "1",
      DISABLE_UPGRADE_COMMAND: "1",
    },
    given: {
      steps: [
        commandList("/upg", "upgrade"),
        commandList("/install-g", "install-github-app"),
        commandList("/extra", "extra-usage"),
        commandList("/shi", "ship"),
        commandList("/ultrar", "ultrareview"),
        commandList("/feedb", "feedback"),
        commandList("/bug", "bug"),
      ],
    },
  },
  {
    kind: "limit",
    // Completed to-do items are drawn the same way with strikethrough forced.
    title: "strikethrough",
    env: { CLAUDE_CODE_FORCE_STRIKETHROUGH: "1" },
    given: {
      plan: steps({
        tool: "TodoWrite",
        input: {
          todos: [
            { content: "probe done item", status: "completed", activeForm: "probing" },
            { content: "probe open item", status: "pending", activeForm: "probing" },
          ],
        },
      }),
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
    // The capability list of the custom model changes nothing its row of the picker shows.
    title: "custom model capabilities",
    env: { ANTHROPIC_CUSTOM_MODEL_OPTION_SUPPORTED_CAPABILITIES: "effort,thinking" },
    given: {
      env: "ANTHROPIC_CUSTOM_MODEL_OPTION=probe-custom-id",
      steps: [MODEL_PICKER],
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
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_FULL_SIGN_IN_LINK"],
    // `claude auth login` in exact mode prints the address to sign in at and waits for the code pasted back; the shortened link it prints by default carries none of the sign-in's parameters.
    exact: true,
    flags: "auth login",
    env: "CLAUDE_CODE_FULL_SIGN_IN_LINK=1",
    stopAt: SIGN_IN_PROMPT,
    shows: ({ screens }) =>
      unwrapped(screens["first"] ?? "").includes("response_type=code")
        ? "the sign-in link printed in full"
        : undefined,
  },
  // An MCP server an OAuth sign-in guards: /mcp signs in to it, the CLI listens for the sign-in's redirect and shows the address to sign in at, and the case does the browser's part. These two run last: the servers they add stay in the CLI's configuration.
  {
    kind: "effect",
    covers: ["MCP_OAUTH_CALLBACK_PORT"],
    mock: { mcp: OAUTH_MCP },
    commands: [`mcp add --transport http probe-oauth-env {mockUrl}/mcp`],
    env: `MCP_OAUTH_CALLBACK_PORT=${String(ENV_CALLBACK_PORT)}`,
    steps: [SIGN_IN_TO_MCP],
    shows: (view) => signedInAt(view, ENV_CALLBACK_PORT),
  },
  {
    kind: "effect",
    covers: ["--callback-port"],
    mock: { mcp: OAUTH_MCP },
    commands: [
      "mcp remove probe-oauth-env",
      `mcp add --transport http --callback-port ${String(FLAG_CALLBACK_PORT)} probe-oauth-flag {mockUrl}/mcp`,
    ],
    commandsWithout: [
      "mcp remove probe-oauth-env",
      "mcp add --transport http probe-oauth-flag {mockUrl}/mcp",
    ],
    steps: [SIGN_IN_TO_MCP],
    shows: (view) => signedInAt(view, FLAG_CALLBACK_PORT),
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_OTEL_FLUSH_TIMEOUT_MS"],
    // Signed in under Claude Code's own sign-in (the terminal script signs the page in first), /logout flushes the telemetry exporters for as long as this timeout allows before it signs out: with every export held, that flush gives up at it, which the debug log records.
    signIn: true,
    mock: {
      holdPaths: ["/v1/logs", "/v1/metrics", "/v1/traces"],
      oauthToken: SIGNED_IN_TOKEN,
    },
    given: [
      "CLAUDE_CODE_ENABLE_TELEMETRY=1",
      "DISABLE_TELEMETRY=0",
      "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=0",
      "OTEL_EXPORTER_OTLP_PROTOCOL=http/json",
      "OTEL_EXPORTER_OTLP_ENDPOINT={mockUrl}",
      "OTEL_METRICS_EXPORTER=otlp",
      "OTEL_LOGS_EXPORTER=otlp",
      "OTEL_METRIC_EXPORT_INTERVAL=500",
      "OTEL_LOGS_EXPORT_INTERVAL=500",
      "CLAUDE_CODE_DEBUG_LOGS_DIR=/work/logout-debug.log",
    ].join("\n"),
    flags: "--debug",
    env: "CLAUDE_CODE_OTEL_FLUSH_TIMEOUT_MS=100",
    // /logout signs out and ends the run.
    steps: [{ kind: "ends", text: "/logout", capture: "logout" }],
    shows: ({ files }) =>
      files.includes("Telemetry flush timed out after 100ms")
        ? "/logout gave up flushing telemetry after 100 ms"
        : undefined,
  },
];
