import type { Step, StepContext } from "claude-runtime/testing/mock-server.ts";
import type { EffectCase, RunView } from "./types.ts";

/** The Foundry route pointed at the mock: a pinned model alias is only treated as a third-party model there, which is where a declared capability list matters. */
const FOUNDRY_ENV =
  "CLAUDE_CODE_USE_FOUNDRY=1\nANTHROPIC_FOUNDRY_BASE_URL={mock}\nANTHROPIC_FOUNDRY_API_KEY=probe-key\nCLAUDE_CODE_MAX_RETRIES=0";

/** How long after the run's first request a later request may still arrive, in a run whose wait was cut short, in milliseconds. */
const CUT_SHORT_MS = 10_000;

/** The thinking mode the CLI asked for, as a short phrase when it is a fixed token budget, else undefined. */
function budgetThinking(view: Readonly<RunView>): string | undefined {
  const thinking = view.request?.body.thinking;
  const type: unknown =
    typeof thinking === "object" && thinking !== null ? Reflect.get(thinking, "type") : undefined;

  return type === "enabled" ? "thinking requested with a token budget" : undefined;
}

/** Launches one background subagent once the Agent tool is offered, then finishes. */
const BACKGROUND_AGENT = ({ results, toolNames }: Readonly<StepContext>): Step | undefined =>
  results.length === 0 && toolNames.includes("Agent")
    ? {
        tool: "Agent",
        input: {
          description: "probe sub",
          prompt: "say hi",
          subagent_type: "general-purpose",
          run_in_background: true,
        },
      }
    : undefined;

/** Cases that show a variable acting through the request or the run's length. */
export const BATCH_6_CASES: readonly EffectCase[] = [
  {
    covers: ["ANTHROPIC_DEFAULT_SONNET_MODEL_SUPPORTED_CAPABILITIES"],
    flags: "--model sonnet --effort high",
    env: `${FOUNDRY_ENV}\nANTHROPIC_DEFAULT_SONNET_MODEL=probe-sonnet-x\nANTHROPIC_DEFAULT_SONNET_MODEL_SUPPORTED_CAPABILITIES=effort,thinking`,
    shows: budgetThinking,
  },
  {
    covers: ["ANTHROPIC_DEFAULT_FABLE_MODEL_SUPPORTED_CAPABILITIES"],
    flags: "--model fable --effort high",
    env: `${FOUNDRY_ENV}\nANTHROPIC_DEFAULT_FABLE_MODEL=probe-fable-x\nANTHROPIC_DEFAULT_FABLE_MODEL_SUPPORTED_CAPABILITIES=effort,thinking`,
    shows: budgetThinking,
  },
  {
    covers: ["CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS"],
    env: "CLAUDE_ENABLE_STREAM_WATCHDOG=1\nCLAUDE_ENABLE_BYTE_WATCHDOG=1\nCLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS=10000\nCLAUDE_CODE_MAX_RETRIES=1",
    fault: (attempt) => (attempt === 1 ? { stallMidStreamMs: 25_000 } : undefined),
    shows: ({ requests, status }: Readonly<RunView>): string | undefined => {
      const [first, second] = requests;
      const gap =
        second === undefined || first === undefined ? 0 : second.receivedAt - first.receivedAt;

      return status === "exit 0" && gap > 0 && gap < 20_000
        ? "the stalled stream was cut off and retried before the stall ended"
        : undefined;
    },
  },
  {
    covers: ["CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS"],
    env: "CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=3000",
    fault: (attempt) => (attempt === 2 ? { stallMs: 20_000 } : undefined),
    plan: BACKGROUND_AGENT,
    shows: ({ requests, status }: Readonly<RunView>): string | undefined => {
      const first = requests[0]?.receivedAt ?? 0;

      return status === "exit 0" &&
        requests.length > 0 &&
        requests.every((request) => request.receivedAt - first < CUT_SHORT_MS)
        ? "the run stopped waiting for the background agent at the ceiling"
        : undefined;
    },
  },
  {
    covers: ["CLAUDE_CODE_WORKER_CHECKIN_SCHEDULE"],
    env: "CLAUDE_AUTO_BACKGROUND_TASKS=1\nCLAUDE_CODE_WORKER_CHECKIN_SCHEDULE=2",
    fault: (attempt) => (attempt === 2 ? { stallMs: 15_000 } : undefined),
    plan: BACKGROUND_AGENT,
    shows: ({ requests }: Readonly<RunView>): string | undefined =>
      requests.some((request) => request.messageText.includes("Still running:"))
        ? "a check-in reminder about the running background agent reached the model"
        : undefined,
  },
];
