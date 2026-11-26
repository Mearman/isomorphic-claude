/** The names the remote effects script shows taking effect, each with a run through the remote provider without the setting and one with it. */
export const REMOTE_EFFECT_COVERS = {
  allowlist: "CLAUDE_CODE_MCP_ALLOWLIST_ENV",
  batchSize: "MCP_SERVER_CONNECTION_BATCH_SIZE",
  authRefreshLock: "CLAUDE_CODE_DISABLE_AUTH_REFRESH_LOCK",
  channels: "--channels",
} as const;
