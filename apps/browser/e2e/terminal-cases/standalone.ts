import type { TerminalCase } from "./types.ts";

/**
 * The terminal cases of what the CLI does as the standalone executable the process presents itself as (`process.execPath` at the executable's file, `Bun.isStandaloneExecutable`): what it asks of the machine about its own install, and what starting its own executable again gives.
 */
export const STANDALONE_TERMINAL_CASES: readonly TerminalCase[] = [
  {
    kind: "failure",
    // --bg starts Claude Code's background service by running the CLI's own executable (`daemon run`), through the launcher CLAUDE_CODE_PROCESS_WRAPPER names when it is set, and reaches it at a socket path under /tmp. The presented executable's file is the shim marker, not a runnable Claude Code, so the CLI refuses to start it through the launcher (and run directly it exits 126); the other variables act only on that service or a session it holds.
    title: "--bg finds no runnable Claude Code for its background service",
    flags: { "--bg": "" },
    env: {
      CLAUDE_CODE_DISABLE_BG_EXIT_HANDOFF: "1",
      CLAUDE_CODE_DISABLE_BG_STABLE_PATH: "1",
      CLAUDE_CODE_PROCESS_WRAPPER: "/usr/bin/env",
      CLAUDE_JOB_DIR: "/work/job",
    },
    exits: true,
    // The screen wraps the message anywhere, so it is matched across line breaks.
    shows:
      /no\s+runnable\s+Claude\s+Code\s+binary\s+was\s+found\s+to\s+run\s+through\s+the\s+configured\s+launcher/u,
  },
  {
    kind: "failure",
    title: "the pinned release does not know --exec",
    flags: { "--exec": "probe-job" },
    exits: true,
    shows: /unknown option '--exec'/u,
  },
];
