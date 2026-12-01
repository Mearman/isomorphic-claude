/**
 * The machine cases of interactive runs: the CLI draws on the page's terminal while its tools run on a sandbox agent, which is where a setting that watches the machine's files, links to a program on it or starts processes of its own can act.
 */
import type { TerminalStep } from "./terminal-run.ts";
import type { MachineCase, MachineView } from "./machine-cases.ts";
import { bash, steps } from "./machine-support.ts";

/** How long a skill written during a session is left before the prompt is asked for it: the CLI notices a new file after a while. */
const SKILL_NOTICE_MS = 30_000;

/** Types the start of a slash command and reads the list of matching commands. */
function commandList(text: string, capture: string): TerminalStep {
  return { kind: "type", text, waitFor: /^\s+(?:❯ )?\/\w|No commands match/mu, capture };
}

/** What the later prompt offered of the skill the first turn wrote into the project. */
function skillOffered(view: Readonly<MachineView>): string {
  return (view.screens["skill"] ?? "").includes("/probe-watch")
    ? "the skill written during the session was offered at the later prompt"
    : "the skill written during the session was not offered at the later prompt";
}

export const TERMINAL_CASES: readonly MachineCase[] = [
  {
    kind: "limit",
    names: ["CLAUDE_CODE_PLUGIN_DIR_WATCH"],
    // A skill written into the project during a session is offered at a later prompt once the CLI has noticed it: read on the machine, whose files the CLI can watch, with the directory watch on or off.
    given: {
      plan: steps(
        bash(
          "mkdir -p .claude/skills/probe-watch && printf -- '---\\nname: probe-watch\\ndescription: probe\\n---\\nbody\\n' > .claude/skills/probe-watch/SKILL.md",
        ),
      ),
      terminal: {
        steps: [
          {
            kind: "send",
            text: "hello from the page",
            // A run through a gateway address is told, while its first call runs, that auto mode will stop being free for it: going on ends that turn, whose call has already run.
            waitFor: /no longer charge for classifier requests/u,
            capture: "notice",
            then: ["Enter"],
            thenWaitFor: /scripted-tools-done|Interrupted/u,
          },
          { kind: "pause", ms: SKILL_NOTICE_MS },
          commandList("/probe-w", "skill"),
        ],
      },
    },
    setting: { env: "CLAUDE_CODE_PLUGIN_DIR_WATCH=0" },
    observe: skillOffered,
  },
];
