/**
 * Cases that assert a recorded limit: names the manifest records unsupported because the run the runner makes shows nothing of them. The effects script runs each case without and with its settings and fails when the two runs differ, which is when the recorded reason has stopped being true and the names need examining again.
 */
export interface LimitCase {
  /** A short name for the case, used in its assertion. */
  readonly title: string;
  /** The settings under test, by manifest name, each with the value the run gives it. */
  readonly env: Readonly<Record<string, string>>;
}

/** The recorded limits the effects script checks. */
export const LIMIT_CASES: readonly LimitCase[] = [
  {
    // Each of these acts only on the interactive terminal interface: its rendering, its keys and pointer, its startup screen, its pickers and its slash commands.
    title: "interactive-interface settings",
    env: {
      ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION: "probe description",
      ANTHROPIC_CUSTOM_MODEL_OPTION_NAME: "probe name",
      ANTHROPIC_DEFAULT_FABLE_MODEL_NAME: "probe fable",
      ANTHROPIC_DEFAULT_HAIKU_MODEL_DESCRIPTION: "probe description",
      ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME: "probe haiku",
      ANTHROPIC_DEFAULT_OPUS_MODEL_NAME: "probe opus",
      ANTHROPIC_DEFAULT_SONNET_MODEL_NAME: "probe sonnet",
      CLAUDE_AX_PREPARK_MS: "50",
      CLAUDE_AX_SCREEN_READER: "1",
      CLAUDE_AX_STARTUP_QUIET_MS: "50",
      CLAUDE_CLIENT_PRESENCE_FILE: "/work/presence",
      CLAUDE_CODE_ACCESSIBILITY: "1",
      CLAUDE_CODE_ALT_SCREEN_FULL_REPAINT: "1",
      CLAUDE_CODE_BS_AS_CTRL_BACKSPACE: "1",
      CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN: "1",
      CLAUDE_CODE_DISABLE_MOUSE: "1",
      CLAUDE_CODE_DISABLE_MOUSE_CLICKS: "1",
      CLAUDE_CODE_DISABLE_VIRTUAL_SCROLL: "1",
      CLAUDE_CODE_ENABLE_AWAY_SUMMARY: "1",
      CLAUDE_CODE_FORCE_STRIKETHROUGH: "1",
      CLAUDE_CODE_FORCE_SYNC_OUTPUT: "1",
      CLAUDE_CODE_FORCE_TERMINAL_IMAGES: "1",
      CLAUDE_CODE_HIDE_CWD: "1",
      CLAUDE_CODE_NATIVE_CURSOR: "1",
      CLAUDE_CODE_NO_FLICKER: "1",
      CLAUDE_CODE_RESUME_HINT_COMMAND: "probe-resume",
      CLAUDE_CODE_SCROLL_SPEED: "3",
      CLAUDE_CODE_SYNTAX_HIGHLIGHT: "0",
      CLAUDE_CODE_TMUX_TRUECOLOR: "1",
      CLAUDE_CODE_YOU_SHOULD_KNOW_DEBUG: "1",
      DISABLE_EXTRA_USAGE_COMMAND: "1",
      DISABLE_INSTALL_GITHUB_APP_COMMAND: "1",
      DISABLE_LOGIN_COMMAND: "1",
      DISABLE_UPGRADE_COMMAND: "1",
      FORCE_HYPERLINK: "1",
      IS_DEMO: "1",
    },
  },
];
