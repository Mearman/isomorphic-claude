import type { EffectCase, RunView } from "./types.ts";

/** Cases that turn off compaction, shown against the compaction a small context window makes the CLI start. */
export const BATCH_8_CASES: readonly EffectCase[] = [
  {
    covers: ["DISABLE_AUTO_COMPACT"],
    // With the window at 3000 tokens the first prompt already fills it, so the CLI compacts first (the case for the window variable shows this); with automatic compaction off it has nothing to make room with and stops at the limit.
    env: "CLAUDE_CODE_MAX_CONTEXT_TOKENS=3000\nDISABLE_AUTO_COMPACT=1",
    shows: ({ raw }) =>
      raw.includes('"terminal_reason":"blocking_limit"') && !raw.includes('"status":"compacting"')
        ? "the CLI stopped at the context limit instead of compacting"
        : undefined,
  },
  {
    covers: ["--debug"],
    // Debug logging writes a log file under the configuration directory, which a run without it does not create.
    flags: "--debug",
    plan: ({ toolNames, results }) =>
      toolNames.includes("Bash") && results.length < 1
        ? {
            tool: "Bash",
            input: { command: "ls /home/user/.claude/debug 2>&1 | head -3; echo end" },
          }
        : undefined,
    shows: ({ toolResults }: Readonly<RunView>): string | undefined => {
      const text = toolResults[0]?.text ?? "";

      return text.includes(".txt") ? "a debug log file was written" : undefined;
    },
  },
];
