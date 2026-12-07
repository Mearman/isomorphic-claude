import type { Fault, Step, StepContext } from "claude-runtime/testing/mock-server.ts";
import { initMessage, resultMessage, type EffectCase, type RunView } from "./types.ts";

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

/** The fields every entry of a session transcript carries. */
const ENTRY_COMMON = {
  isSidechain: false,
  userType: "external",
  cwd: "/work",
  sessionId: INTERRUPTED_SESSION,
  version: "2.1.328",
} as const;

/** A session transcript cut off in the middle of a turn: the user asked, the model made a tool call and the result came back, but no reply followed. */
function interruptedTranscript(withResult = true): string {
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

  return `${(withResult ? entries : entries.slice(0, 2)).map((entry) => JSON.stringify(entry)).join("\n")}\n`;
}

function oneBash(command: string, extra: Readonly<Record<string, unknown>> = {}) {
  return ({ results }: Readonly<StepContext>): Step | undefined =>
    results.length === 0
      ? { tool: "Bash", input: { command, description: "probe", ...extra } }
      : undefined;
}
function writeFile(file: string, content: string) {
  return {
    plan: ({ results }: Readonly<StepContext>): Step | undefined =>
      results.length === 0 ? { tool: "Write", input: { file_path: file, content } } : undefined,
  };
}

const MCP1 = `--mcp-config '{"mcpServers":{"h1":{"type":"http","url":"{mock}/v1/messages/h1"}}}'`;
const STALL12 = (attempt: number): Fault | undefined =>
  attempt <= 2 ? { stallMs: 12000 } : undefined;
const RESUME = `CLAUDE_CONFIG_DIR=${CONFIG_DIR}`;
const marker = (m: string) => writeFile("/work/CLAUDE.md", m);
const interrupted = {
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
};

const cutOff = {
  plan: ({ results }: Readonly<StepContext>): Step | undefined =>
    results.length === 0
      ? {
          tool: "Write",
          input: {
            file_path: `${CONFIG_DIR}/projects/-work/${INTERRUPTED_SESSION}.jsonl`,
            content: interruptedTranscript(false),
          },
        }
      : undefined,
};

/** Whether a parsed `result` message lists at least one denial skipped because auto mode had no safety check. */
function hasUncheckedAutoModeDenial(result: Readonly<Record<string, unknown>>): boolean {
  const denials: unknown = result["permission_denials"];

  return (
    Array.isArray(denials) &&
    denials.some(
      (denial) =>
        typeof denial === "object" &&
        denial !== null &&
        Reflect.get(denial, "auto_mode_unchecked") !== undefined,
    )
  );
}

export const BATCH_7_CASES: readonly EffectCase[] = [
  {
    covers: ["CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD"],
    flags: "--add-dir /work/extra",
    env: "CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1",
    setup: writeFile("/work/extra/CLAUDE.md", "EXTRA-DIR-MARKER-123"),
    shows: ({ requests }: Readonly<RunView>): string | undefined =>
      requests.some((q) => q.messageText.includes("EXTRA-DIR-MARKER-123"))
        ? "the added directory's CLAUDE.md reached the model"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_DISABLE_DANGEROUS_RM_TIMEOUT"],
    flags: "--permission-mode auto",
    env: "CLAUDE_CODE_DISABLE_DANGEROUS_RM_TIMEOUT=1",
    plan: oneBash("rm -rf /usr"),
    shows: ({ toolResults }: Readonly<RunView>): string | undefined =>
      toolResults[0]?.isError === true && toolResults[0].text.includes("Auto mode is unavailable")
        ? "the critical removal went to the classifier path, not the built-in denial"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_DISABLE_UNCHECKED_ACTIONS_ERROR"],
    // Under auto mode without a session safety check, an unchecked tool refusal causes Claude Code to mark the final success result `is_error: true` unless this variable is set to 1.
    flags: "--permission-mode auto",
    env: "CLAUDE_CODE_DISABLE_UNCHECKED_ACTIONS_ERROR=1",
    since: "2.1.337",
    plan: oneBash("curl https://example.com"),
    shows: ({ raw }: Readonly<RunView>): string | undefined => {
      const result = resultMessage(raw);
      if (result === undefined) return undefined;

      return result["subtype"] === "success" &&
        result["is_error"] === false &&
        hasUncheckedAutoModeDenial(result)
        ? "the success result kept is_error false after an unchecked auto-mode denial"
        : undefined;
    },
  },
  {
    covers: ["CLAUDE_CODE_ENABLE_TASKS"],
    env: "CLAUDE_CODE_ENABLE_TODO_TOOLS=1\nCLAUDE_CODE_ENABLE_TASKS=0",
    shows: (view: Readonly<RunView>): string | undefined => {
      const t = initMessage(view.raw)?.["tools"];

      return Array.isArray(t) && t.includes("TodoWrite") && !t.includes("TaskCreate")
        ? "TodoWrite listed instead of the Task tools"
        : undefined;
    },
  },
  {
    covers: ["MCP_PROTOCOL_NEGOTIATION"],
    flags: MCP1,
    env: "MCP_PROTOCOL_NEGOTIATION=legacy",
    shows: ({ requests }: Readonly<RunView>): string | undefined => {
      const probes = requests.filter((q) => q.url.startsWith("/v1/messages/h1"));

      return probes.length > 0 && probes.every((q) => q.headers["mcp-method"] === undefined)
        ? "the server was reached with the earlier handshake only, no discover probe"
        : undefined;
    },
  },
  {
    covers: ["CLAUDE_CODE_RESUME_INTERRUPTED_TURN"],
    flags: "--continue",
    env: `${RESUME}\nCLAUDE_CODE_RESUME_INTERRUPTED_TURN=1`,
    prompt: "probe-resume-turn",
    setup: interrupted,
    shows: ({ requests }: Readonly<RunView>): string | undefined => {
      const first = requests[0];

      return first !== undefined &&
        first.messageText.includes("an interrupted question") &&
        !first.messageText.includes("probe-resume-turn")
        ? "the interrupted turn was sent on its own before the prompt"
        : undefined;
    },
  },
  {
    covers: ["--setting-sources"],
    flags: "--setting-sources user",
    setup: marker("SETTING-SOURCES-MARKER-777"),
    shows: ({ requests, files }: Readonly<RunView>): string | undefined =>
      files.includes("/work/CLAUDE.md") &&
      requests.length > 0 &&
      !requests.some((q) => q.messageText.includes("SETTING-SOURCES-MARKER-777"))
        ? "the project CLAUDE.md was not loaded"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_MCP_STARTUP_WAIT_MS"],
    flags: MCP1,
    env: "CLAUDE_CODE_MCP_STARTUP_WAIT_MS=3000",
    fault: STALL12,
    shows: ({ requests }: Readonly<RunView>): string | undefined => {
      const probe = requests.find((q) => q.url.startsWith("/v1/messages/h1"));
      const turn = requests.find((q) => q.url.startsWith("/v1/messages?") && q.toolCount > 0);

      return probe !== undefined && turn !== undefined && turn.receivedAt - probe.receivedAt < 8000
        ? "the first turn left the connecting server behind after the set wait"
        : undefined;
    },
  },
  {
    covers: ["MCP_CONNECTION_NONBLOCKING"],
    flags: MCP1,
    env: "MCP_CONNECTION_NONBLOCKING=0\nCLAUDE_CODE_MCP_STARTUP_WAIT_MS=0",
    fault: STALL12,
    shows: ({ requests }: Readonly<RunView>): string | undefined => {
      const probe = requests.find((q) => q.url.startsWith("/v1/messages/h1"));
      const turn = requests.find((q) => q.url.startsWith("/v1/messages?") && q.toolCount > 0);

      return probe !== undefined && turn !== undefined && turn.receivedAt - probe.receivedAt > 4000
        ? "the first turn waited for the server to connect"
        : undefined;
    },
  },
  {
    covers: ["CLAUDE_CODE_RESUME_INTERRUPTED_TURN_MAX_AGE_MS"],
    // The interrupted turn is a minute old and the limit one second, so the CLI does not continue it on its own: the prompt goes out in the one request, where without the limit a request for the interrupted turn comes first.
    flags: "--continue",
    env: `${RESUME}\nCLAUDE_CODE_RESUME_INTERRUPTED_TURN=1\nCLAUDE_CODE_RESUME_INTERRUPTED_TURN_MAX_AGE_MS=1000`,
    prompt: "probe-resume-turn",
    setup: interrupted,
    shows: ({ requests }: Readonly<RunView>): string | undefined =>
      requests.length === 1 && requests[0]?.messageText.includes("probe-resume-turn") === true
        ? "the turn too old to continue was left, and the prompt went out in the one request"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_RESUME_SHOWS_CUT_OFF_CALLS"],
    // The transcript ends in a tool call with no result; with the variable the resumed request shows that cut-off call and tells the model to continue from where it left off, and without it the request does not.
    flags: "--continue",
    env: `${RESUME}\nCLAUDE_CODE_RESUME_INTERRUPTED_TURN=1\nCLAUDE_CODE_RESUME_SHOWS_CUT_OFF_CALLS=1`,
    prompt: "probe-resume-turn",
    setup: cutOff,
    shows: ({ requests }: Readonly<RunView>): string | undefined =>
      requests[0]?.messageText.includes("Continue from where you left off.") === true
        ? "the resumed request showed the cut-off call and continued from it"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_DISABLE_POLICY_SKILLS"],
    // A skill in the managed skills directory, which the build reads at the path of the platform it was made for, Linux or macOS, is offered as a slash command unless managed skills are turned off.
    setup: {
      plan: ({ results }: Readonly<StepContext>): Step | undefined =>
        results.length === 0
          ? {
              tool: "Bash",
              input: {
                command: ["/etc/claude-code", "/Library/Application Support/ClaudeCode"]
                  .map((root) => {
                    const dir = `"${root}/.claude/skills/probe-policy"`;

                    return `mkdir -p ${dir} && printf -- '---\\nname: probe-policy\\ndescription: probe\\n---\\nbody\\n' > ${dir}/SKILL.md`;
                  })
                  .join(" && "),
                description: "probe",
              },
            }
          : undefined,
    },
    env: "CLAUDE_CODE_DISABLE_POLICY_SKILLS=1",
    shows: ({ raw }: Readonly<RunView>): string | undefined => {
      const commands = initMessage(raw)?.["slash_commands"];

      return Array.isArray(commands) && commands.length > 0 && !commands.includes("probe-policy")
        ? "the managed skill was left out of the commands the run listed"
        : undefined;
    },
  },
];
