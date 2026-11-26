import type {
  Fault,
  RequestSummary,
  Step,
  StepContext,
} from "claude-runtime/testing/mock-server.ts";
import type { EffectCase, RunView } from "./types.ts";

/** The prompt of the workflow's first agent, which marks its requests to the mock. */
export const LEADER_PROMPT = "probe-leader-agent: say hi";

/** The prompt of the workflow's second agent. */
const SIBLING_PROMPT = "probe-sibling-agent: say hi";

/** The script of a workflow that starts two agents side by side. */
const TWO_AGENTS = `export const meta = { name: "probe", description: "probe" };\nawait parallel([() => agent(${JSON.stringify(LEADER_PROMPT)}), () => agent(${JSON.stringify(SIBLING_PROMPT)})]);`;

/** A plan that launches the two-agent workflow once the CLI offers its tool, then finishes. */
export function launchWorkflow({ toolNames, results }: Readonly<StepContext>): Step | undefined {
  return toolNames.includes("Workflow") && results.length === 0
    ? { tool: "Workflow", input: { script: TWO_AGENTS } }
    : undefined;
}

/** How long the mock holds the first agent's reply, so a sibling that waits on it, or on a stagger shorter than this, shows the wait. */
export const LEADER_HOLD_MS = 7000;

/** Holds every reply to the first agent's requests for `LEADER_HOLD_MS`; answers the rest at once. */
export function holdLeader(_attempt: number, summary: Readonly<RequestSummary>): Fault | undefined {
  return summary.messageText.includes(LEADER_PROMPT)
    ? { stallMidStreamMs: LEADER_HOLD_MS }
    : undefined;
}

/** When one agent of the workflow started and how long it ran. */
export interface AgentTimes {
  readonly startedAt: number;
  readonly durationMs: number;
}

/** The finished agents of the workflow by their 1-based index, as the last progress event that reports each one says. */
export function agentTimes(raw: string): ReadonlyMap<number, AgentTimes> {
  const agents = new Map<number, AgentTimes>();
  for (const line of raw.split("\n")) {
    if (!line.includes('"workflow_progress"')) continue;
    const event: unknown = JSON.parse(line);
    const progress: unknown =
      typeof event === "object" && event !== null
        ? Reflect.get(event, "workflow_progress")
        : undefined;
    if (!Array.isArray(progress)) continue;
    for (const entry of progress) {
      if (typeof entry !== "object" || entry === null) continue;
      const index: unknown = Reflect.get(entry, "index");
      const startedAt: unknown = Reflect.get(entry, "startedAt");
      const durationMs: unknown = Reflect.get(entry, "durationMs");
      if (
        typeof index === "number" &&
        typeof startedAt === "number" &&
        typeof durationMs === "number"
      ) {
        agents.set(index, { startedAt, durationMs });
      }
    }
  }

  return agents;
}

/** Cases that show a workflow setting acting on the agents a workflow starts. */
export const WORKFLOW_CASES: readonly EffectCase[] = [
  {
    covers: ["CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS"],
    flags: "--permission-mode bypassPermissions",
    env: "CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS=1",
    plan: launchWorkflow,
    // Two agents started side by side run at once unless the bound is one, when the second starts only once the first has finished.
    shows: ({ raw }: Readonly<RunView>): string | undefined => {
      const agents = agentTimes(raw);
      const first = agents.get(1);
      const second = agents.get(2);

      return first !== undefined &&
        second !== undefined &&
        second.startedAt >= first.startedAt + first.durationMs
        ? "the second agent started only after the first had finished"
        : undefined;
    },
  },
];
