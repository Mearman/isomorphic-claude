/** The names the terminal script shows taking effect, by the assertion that shows each: they act only on the interactive interface, which a print run never draws. */
export const TERMINAL_COVERS = {
  ANTHROPIC_GOOGLE_CLOUD_PROJECT: "probe-project",
  ANTHROPIC_GOOGLE_CLOUD_LOCATION: "probe-location",
  ANTHROPIC_GOOGLE_CLOUD_WORKSPACE_ID: "probe-workspace",
} as const;

/** The settings that ask the CLI to fetch the account's skills at an interactive start, each with the value the terminal script gives it: the names of its limit assertion, which fails when an interactive run asks for anything but the model. */
export const SYNC_SETTINGS = {
  CLAUDE_CODE_SYNC_SKILLS: "1",
  CLAUDE_CODE_SYNC_SKILLS_WAIT_TIMEOUT_MS: "20000",
} as const;
