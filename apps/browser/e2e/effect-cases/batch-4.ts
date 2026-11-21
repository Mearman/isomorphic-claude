import type { Step, StepContext } from "claude-runtime/testing/mock-server.ts";
import type { EffectCase } from "./types.ts";

/** The configuration directory the run uses, so the transcript the setup run writes is the only session it can continue: the setup run's own session lives under the default directory. */
const CONFIG_DIR = "/work/cfg";

/** The identifier of the interrupted session the setup run writes. */
const INTERRUPTED_SESSION = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

/** The identifiers of the three transcript entries, in order. */
const ENTRY_IDS = [
  "11111111-2222-4333-8444-555555555551",
  "11111111-2222-4333-8444-555555555552",
  "11111111-2222-4333-8444-555555555553",
] as const;

/** How far back the transcript's last entry is dated, so it is not in the future of the run. */
const AGE_MS = 60_000;

/** The continuation message the case sets, which a run that continues the interrupted turn then sends. */
const CUSTOM_RESUME_PROMPT = "probe-resume-prompt";

/** The fields every entry of a session transcript carries. */
const ENTRY_COMMON = {
  isSidechain: false,
  userType: "external",
  cwd: "/work",
  sessionId: INTERRUPTED_SESSION,
  version: "2.1.328",
} as const;

/** A session transcript cut off in the middle of a turn: the user asked, the model made a tool call and the result came back, but no reply followed. */
function interruptedTranscript(): string {
  const at = (offsetMs: number): string => new Date(Date.now() - AGE_MS + offsetMs).toISOString();
  const entries: readonly Record<string, unknown>[] = [
    {
      ...ENTRY_COMMON,
      parentUuid: null,
      type: "user",
      message: { role: "user", content: "an interrupted question" },
      uuid: ENTRY_IDS[0],
      timestamp: at(0),
    },
    {
      ...ENTRY_COMMON,
      parentUuid: ENTRY_IDS[0],
      type: "assistant",
      message: {
        id: "msg_probe1",
        type: "message",
        role: "assistant",
        model: "qwen3.8-27b",
        content: [
          {
            type: "tool_use",
            id: "toolu_probe1",
            name: "Bash",
            input: { command: "echo hi", description: "probe" },
          },
        ],
        stop_reason: "tool_use",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
      uuid: ENTRY_IDS[1],
      timestamp: at(1000),
    },
    {
      ...ENTRY_COMMON,
      parentUuid: ENTRY_IDS[1],
      type: "user",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_probe1", content: "hi" }],
      },
      uuid: ENTRY_IDS[2],
      timestamp: at(2000),
    },
  ];

  return `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
}

/** Cases whose effect shows in what the mock model is sent. */
export const BATCH_4_CASES: readonly EffectCase[] = [
  {
    covers: ["CLAUDE_CODE_RESUME_PROMPT"],
    flags: "--continue",
    env: `CLAUDE_CONFIG_DIR=${CONFIG_DIR}\nCLAUDE_CODE_RESUME_INTERRUPTED_TURN=1\nCLAUDE_CODE_RESUME_PROMPT=${CUSTOM_RESUME_PROMPT}`,
    setup: {
      plan: ({ results }: Readonly<StepContext>): Step | undefined =>
        results.length === 0
          ? {
              tool: "Write",
              input: {
                file_path: `${CONFIG_DIR}/projects/-work/${INTERRUPTED_SESSION}.jsonl`,
                content: interruptedTranscript(),
              },
            }
          : undefined,
    },
    shows: ({ requests }) =>
      requests.some((seen) => seen.messageText.split("\n").includes(CUSTOM_RESUME_PROMPT))
        ? "the interrupted turn continued with the message the variable sets"
        : undefined,
  },
];
