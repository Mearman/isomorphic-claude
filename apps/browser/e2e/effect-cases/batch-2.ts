import type { Step, StepContext } from "claude-runtime/testing/mock-server.ts";
import { header, initMessage, type EffectCase, type RunView } from "./types.ts";

/** The names in the `init` message's list `key` (`tools`, `agents`), or an empty list when it has none. */
function initNames(view: Readonly<RunView>, key: string): readonly string[] {
  const value: unknown = initMessage(view.raw)?.[key];

  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

/** A plan that runs one Bash command and then ends the turn. */
function oneBash(
  command: string,
  extra: Readonly<Record<string, unknown>> = {},
): (context: Readonly<StepContext>) => Step | undefined {
  return ({ results }) =>
    results.length === 0
      ? { tool: "Bash", input: { command, description: "probe", ...extra } }
      : undefined;
}

/** A plan that runs `count` Bash commands, one per turn. */
function manyBash(count: number): (context: Readonly<StepContext>) => Step | undefined {
  return ({ results }) =>
    results.length < count
      ? { tool: "Bash", input: { command: "echo probe", description: "probe" } }
      : undefined;
}

/** A plan that starts one Explore subagent and then ends the turn; the subagent's own requests carry its system prompt. */
function oneSubagent({ results, toolNames }: Readonly<StepContext>): Step | undefined {
  return results.length === 0
    ? {
        tool: toolNames.includes("Agent") ? "Agent" : "Task",
        input: { description: "probe", prompt: "say hi", subagent_type: "Explore" },
      }
    : undefined;
}

/** A plan that creates one task and then lists the directory the CLI keeps task lists in. */
function createTaskThenList({ results }: Readonly<StepContext>): Step | undefined {
  const steps: readonly Step[] = [
    { tool: "TaskCreate", input: { subject: "probe", description: "probe task" } },
    { tool: "Bash", input: { command: "ls /home/user/.claude/tasks", description: "list" } },
  ];

  return steps[results.length];
}

/** The run's own reported duration in milliseconds, from the result line of its stream, or zero when there is none. */
function durationMs(raw: string): number {
  const match = /"duration_ms":(\d+)/u.exec(raw);

  return match?.[1] === undefined ? 0 : Number(match[1]);
}

/** The least duration of a run whose two 529 retries wait on a 4000 ms base delay: the same run with the default base delay takes far less. */
const OVERLOAD_BACKOFF_FLOOR_MS = 8000;

/** The text of the first scripted tool result, or an empty string. */
function firstResult(view: Readonly<RunView>): string {
  return view.toolResults[0]?.text ?? "";
}

/** The settings JSON that points the CLI's base URL at a closed port, which the run can only escape when the host ignores settings-file provider variables. */
const SETTINGS_WITH_DEAD_BASE_URL = `--settings '{"env":{"ANTHROPIC_BASE_URL":"http://127.0.0.1:1"}}'`;

/** Cases that show an environment variable or flag of this batch acting. */
export const BATCH_2_CASES: readonly EffectCase[] = [
  {
    covers: ["ANTHROPIC_DEFAULT_FABLE_MODEL"],
    flags: "--model fable",
    env: "ANTHROPIC_DEFAULT_FABLE_MODEL=probe-fable",
    shows: ({ request }) =>
      request?.body.model === "probe-fable" ? "the fable alias resolved to it" : undefined,
  },
  {
    covers: ["ANTHROPIC_DEFAULT_MODEL"],
    flags: "--model default",
    env: "ANTHROPIC_DEFAULT_MODEL=probe-default",
    shows: ({ request }) =>
      request?.body.model === "probe-default" ? "the default alias resolved to it" : undefined,
  },
  {
    covers: ["CLAUDE_CODE_MAX_TURNS"],
    env: "CLAUDE_CODE_MAX_TURNS=2",
    plan: manyBash(4),
    shows: ({ raw, status }) =>
      status === "exit 1" && raw.includes("error_max_turns")
        ? "stopped at the turn cap"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_ENABLE_TODO_TOOLS"],
    env: "CLAUDE_CODE_ENABLE_TODO_TOOLS=1",
    shows: (view) =>
      initNames(view, "tools").includes("TaskCreate") ? "task tools listed at start" : undefined,
  },
  {
    covers: ["CLAUDE_CODE_SIMPLE"],
    env: "CLAUDE_CODE_SIMPLE=1",
    shows: (view: Readonly<RunView>): string | undefined => {
      const tools = initNames(view, "tools");

      return tools.length > 0 && !tools.includes("Glob") ? "reduced tool set" : undefined;
    },
  },
  {
    covers: ["--bare"],
    flags: "--bare",
    shows: (view: Readonly<RunView>): string | undefined => {
      const tools = initNames(view, "tools");

      return tools.length > 0 && !tools.includes("Glob") ? "reduced tool set" : undefined;
    },
  },
  {
    covers: ["CLAUDE_CODE_DISABLE_AGENT_VIEW"],
    env: "CLAUDE_CODE_DISABLE_AGENT_VIEW=1",
    shows: (view: Readonly<RunView>): string | undefined => {
      const agents = initNames(view, "agents");

      return agents.includes("Explore") && !agents.includes("claude")
        ? "the claude agent is not listed"
        : undefined;
    },
  },
  {
    covers: ["CLAUDE_CODE_DISABLE_BACKGROUND_TASKS"],
    env: "CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1",
    plan: oneBash("echo probe", { run_in_background: true }),
    shows: (view) =>
      view.toolResults[0]?.isError === true && firstResult(view).includes("run_in_background")
        ? "run_in_background refused"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_DISABLE_MOUNTED_DRIVE_RM_PROMPT"],
    env: "CLAUDE_CODE_DISABLE_MOUNTED_DRIVE_RM_PROMPT=1",
    plan: oneBash("rm -rf /Volumes/USB/x"),
    shows: (view) =>
      view.toolResults[0]?.isError === false &&
      firstResult(view).includes("completed with no output")
        ? "rm of a mounted drive path allowed"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_DISABLE_SUBSTITUTION_RM_PROMPT"],
    env: "CLAUDE_CODE_DISABLE_SUBSTITUTION_RM_PROMPT=1",
    // A nested target avoids /work tripping the separate critical-directory check once command-substitution rejection is disabled.
    plan: oneBash('rm -rf "$(echo /tmp/probe-sub-rm)"'),
    shows: (view) =>
      view.toolResults[0]?.isError === false &&
      firstResult(view).includes("completed with no output")
        ? "rm of a substitution output allowed"
        : undefined,
  },
  {
    covers: ["CLAUDE_CONFIG_DIR"],
    env: "CLAUDE_CONFIG_DIR=/home/user/probe-config",
    shows: (view: Readonly<RunView>): string | undefined => {
      const memory: unknown = initMessage(view.raw)?.["memory_paths"];
      const auto: unknown =
        typeof memory === "object" && memory !== null ? Reflect.get(memory, "auto") : undefined;

      return typeof auto === "string" && auto.startsWith("/home/user/probe-config/")
        ? "memory path under it"
        : undefined;
    },
  },
  {
    covers: ["CLAUDE_CODE_DEBUG_LOG_LEVEL"],
    flags: "--debug-file /work/dbg.log",
    env: "CLAUDE_CODE_DEBUG_LOG_LEVEL=error",
    shows: ({ files }) =>
      files.includes("/work/dbg.log") && files.includes("[ERROR]") && !files.includes("[DEBUG]")
        ? "debug log holds only errors"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST"],
    flags: SETTINGS_WITH_DEAD_BASE_URL,
    env: "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST=1",
    shows: ({ request, status }) =>
      request !== undefined && status === "exit 0"
        ? "settings base URL ignored, the mock was reached"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_SUBPROCESS_ENV_SCRUB"],
    env: "CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1",
    shows: ({ raw, status }) =>
      status === "exit 1" && raw.includes("bubblewrap is required for subprocess env scrubbing")
        ? "start refused without bubblewrap"
        : undefined,
  },
  {
    covers: ["FORCE_PROMPT_CACHING_5M"],
    env: "ENABLE_PROMPT_CACHING_1H=1\nFORCE_PROMPT_CACHING_5M=1",
    shows: ({ request }) =>
      header(request, "anthropic-beta") !== "" &&
      !header(request, "anthropic-beta").includes("extended-cache-ttl")
        ? "no extended-cache-ttl beta"
        : undefined,
  },
  {
    covers: ["--disable-slash-commands"],
    flags: "--disable-slash-commands",
    shows: (view: Readonly<RunView>): string | undefined => {
      const tools = initNames(view, "tools");

      return tools.length > 0 && !tools.includes("Skill") && initNames(view, "skills").length === 0
        ? "no skills and no Skill tool"
        : undefined;
    },
  },
  {
    covers: ["--safe-mode"],
    flags: "--safe-mode",
    shows: (view: Readonly<RunView>): string | undefined => {
      const agents = initNames(view, "agents");

      return agents.includes("Explore") &&
        !agents.includes("statusline-setup") &&
        initMessage(view.raw)?.["memory_paths"] === undefined
        ? "no memory path and no statusline agent"
        : undefined;
    },
  },
  {
    covers: ["--agent"],
    flags: "--agent Explore",
    shows: (view: Readonly<RunView>): string | undefined => {
      const tools = initNames(view, "tools");

      return tools.includes("Read") && !tools.includes("Write")
        ? "the Explore agent's tool set"
        : undefined;
    },
  },
  {
    covers: ["--json-schema"],
    flags: `--json-schema '{"type":"object","properties":{"a":{"type":"string"}},"required":["a"]}'`,
    shows: ({ request }) =>
      request?.toolNames.includes("StructuredOutput") === true
        ? "StructuredOutput tool offered"
        : undefined,
  },
  {
    covers: ["--version"],
    flags: "--version",
    shows: ({ raw, requests, status }) =>
      status === "exit 0" && requests.length === 0 && raw.includes("(Claude Code)")
        ? "printed the version, no model request"
        : undefined,
  },
  {
    covers: ["--name"],
    flags: "--name probe-name",
    shows: ({ raw }) =>
      raw.includes('"subtype":"session_title_changed","title":"probe-name"')
        ? "session title set"
        : undefined,
  },
  {
    covers: ["--append-subagent-system-prompt"],
    flags: "--append-subagent-system-prompt PROBE-SUB",
    plan: oneSubagent,
    shows: ({ requests }) =>
      requests.some((request) => request.body.system.includes("PROBE-SUB"))
        ? "subagent system prompt carries it"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_PLUGIN_DIRS"],
    env: "CLAUDE_CODE_PLUGIN_DIRS=/home/user/nope",
    shows: (view: Readonly<RunView>): string | undefined => {
      const errors: unknown = initMessage(view.raw)?.["plugin_errors"];

      return Array.isArray(errors) && JSON.stringify(errors).includes("path-not-found")
        ? "plugin directory looked up"
        : undefined;
    },
  },
  {
    covers: ["API_TIMEOUT_MS"],
    env: "API_TIMEOUT_MS=2000",
    // The first reply is held for longer than the timeout, so the CLI gives up on it and asks again; without the variable the held reply is just waited for.
    fault: (attempt) => (attempt === 1 ? { stallMs: 6000 } : undefined),
    shows: ({ raw }) =>
      raw.includes('"subtype":"api_retry"') ? "request timed out and retried" : undefined,
  },
  {
    covers: ["CLAUDE_CODE_SKIP_PROMPT_HISTORY"],
    env: "CLAUDE_CODE_SKIP_PROMPT_HISTORY=1",
    plan: oneBash("ls /home/user/.claude/projects/-work"),
    shows: (view: Readonly<RunView>): string | undefined =>
      firstResult(view).includes("memory") && !firstResult(view).includes(".jsonl")
        ? "no session transcript written"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_TASK_LIST_ID"],
    env: "CLAUDE_CODE_ENABLE_TODO_TOOLS=1\nCLAUDE_CODE_TASK_LIST_ID=probe-list",
    plan: createTaskThenList,
    shows: ({ toolResults }) =>
      toolResults[1]?.text.includes("probe-list") === true
        ? "task list directory named by it"
        : undefined,
  },
  {
    covers: ["ANTHROPIC_AWS_WORKSPACE_ID"],
    env: "CLAUDE_CODE_USE_ANTHROPIC_AWS=1\nCLAUDE_CODE_SKIP_ANTHROPIC_AWS_AUTH=1\nANTHROPIC_AWS_BASE_URL={mock}\nANTHROPIC_AWS_API_KEY=probe-aws\nANTHROPIC_AWS_WORKSPACE_ID=ws-probe",
    shows: ({ request }) =>
      header(request, "anthropic-workspace-id") === "ws-probe"
        ? "anthropic-workspace-id header"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_EFFORT_LEVEL"],
    env: "CLAUDE_CODE_EFFORT_LEVEL=low",
    shows: ({ request }: Readonly<RunView>): string | undefined => {
      const config: unknown = request?.body.outputConfig;

      return typeof config === "object" &&
        config !== null &&
        Reflect.get(config, "effort") === "low"
        ? "output_config effort low"
        : undefined;
    },
  },
  {
    covers: ["DISABLE_PROMPT_CACHING_OPUS"],
    flags: "--model opus",
    env: "DISABLE_PROMPT_CACHING_OPUS=1",
    shows: ({ request }) =>
      request?.body.model?.startsWith("claude-opus") === true &&
      request.body.cacheControlCount === 0
        ? "no cache_control markers on an Opus request"
        : undefined,
  },
  {
    covers: ["--fallback-model"],
    flags: "--fallback-model probe-fb",
    fault: (attempt) => (attempt <= 4 ? { status: 529 } : undefined),
    shows: ({ requests }) =>
      requests.some((request) => request.body.model === "probe-fb")
        ? "retried on the fallback model after overloads"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS"],
    env: "CLAUDE_CODE_RETRY_WATCHDOG=1\nCLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS=1000",
    fault: (attempt) => (attempt <= 3 ? { status: 429, retryAfterSeconds: 3 } : undefined),
    shows: ({ requests, status }) =>
      status === "exit 1" && requests.length < 4
        ? "gave up once the wait cap was spent"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_OVERLOADED_RETRY_BASE_DELAY_MS"],
    env: "CLAUDE_CODE_OVERLOADED_RETRY_BASE_DELAY_MS=4000",
    fault: (attempt) => (attempt <= 2 ? { status: 529 } : undefined),
    shows: ({ raw }) =>
      durationMs(raw) >= OVERLOAD_BACKOFF_FLOOR_MS
        ? "retries waited on the longer base delay"
        : undefined,
  },
];
