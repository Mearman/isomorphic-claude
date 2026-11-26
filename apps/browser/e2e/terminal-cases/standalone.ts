import type { Step, StepContext } from "claude-runtime/testing/mock-server.ts";
import type { TerminalStep, TerminalView } from "../terminal-run.ts";
import type { TerminalCase } from "./types.ts";

/** How long after its prompt is drawn the CLI is given to ask the package managers who installed it. */
const INSTALL_CHECK_MS = 5_000;

/** What the recording dpkg writes for each question, and where. */
const ASKED = "package-manager-asked";
const ASKED_LOG = "/work/package-managers.log";

/** The message the install check case sends once the check has had its time. */
const MESSAGE: TerminalStep = { kind: "message", text: "hello from the page" };

/** A scripted Bash call. */
function bash(command: string): Step {
  return { tool: "Bash", input: { command, description: "probe" } };
}

/** A plan that makes each of `calls` in turn, one per model turn, then finishes. */
function steps(...calls: readonly Step[]): (context: Readonly<StepContext>) => Step | undefined {
  return (context) => calls[context.results.length];
}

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
  {
    kind: "effect",
    covers: ["DISABLE_INSTALLATION_CHECKS"],
    // Once its prompt is drawn the CLI asks the system's package managers whether one installed its executable; a dpkg first on PATH records each question, which a tool call at the first message reads back to the mock.
    setup: steps(
      bash(
        `mkdir -p /work/bin && printf '#!/bin/sh\\necho ${ASKED} >> ${ASKED_LOG}\\nexit 1\\n' > /work/bin/dpkg`,
      ),
    ),
    given: "PATH=/work/bin:/usr/local/bin:/usr/bin:/bin",
    env: "DISABLE_INSTALLATION_CHECKS=1",
    plan: steps(bash(`cat ${ASKED_LOG} 2>/dev/null; echo read`)),
    // The questions go out while the prompt is drawn; the message waits past them.
    steps: [{ kind: "pause", ms: INSTALL_CHECK_MS }, MESSAGE],
    shows: ({ requests }: Readonly<TerminalView>): string | undefined => {
      const read = requests.filter((request) => request.result?.includes("read") === true);

      return read.length > 0 && !read.some((request) => request.result?.includes(ASKED) === true)
        ? "no package manager was asked who installed the executable"
        : undefined;
    },
  },
];
