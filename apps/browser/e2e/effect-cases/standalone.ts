import type { Step, StepContext } from "claude-runtime/testing/mock-server.ts";
import type { EffectCase } from "./types.ts";

/** A plan that makes each of `calls` in turn, one per tool result the conversation holds, then finishes. */
function inTurn(...calls: readonly Step[]): (context: Readonly<StepContext>) => Step | undefined {
  return ({ results }) => calls[results.length];
}

/** A scripted Bash call. */
function bash(command: string): Step {
  return { tool: "Bash", input: { command, description: "probe" } };
}

/** Where the stand-in for the machine's ripgrep records each run of it. */
const RIPGREP_LOG = "/work/rg-runs.log";

/** The line the stand-in records, which no error about the record names. */
const RAN = "machine-ripgrep-ran";

/**
 * Cases of what the CLI does as the standalone executable the process presents itself as (`Bun.isStandaloneExecutable`, with `process.execPath` at the executable's file): the settings that choose between what the executable carries and what the machine has.
 */
export const STANDALONE_CASES: readonly EffectCase[] = [
  {
    covers: ["USE_BUILTIN_RIPGREP"],
    // The machine's ripgrep is replaced by a script that records each run of it: by default Glob runs the executable's own ripgrep and nothing is recorded; at 0 it runs the machine's.
    env: "USE_BUILTIN_RIPGREP=0",
    plan: inTurn(
      bash(`printf '#!/bin/sh\\necho ${RAN} >> ${RIPGREP_LOG}\\n' > /usr/bin/rg`),
      { tool: "Glob", input: { pattern: "*.txt" } },
      bash(`cat ${RIPGREP_LOG}`),
    ),
    shows: ({ toolResults }) =>
      toolResults[2]?.text.includes(RAN) === true
        ? "Glob ran the machine's ripgrep, not the executable's own"
        : undefined,
  },
];
