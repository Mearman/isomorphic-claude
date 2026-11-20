import type { Step } from "claude-runtime/testing/mock-server.ts";
import { header, initMessage, type EffectCase, type RunView } from "./types.ts";

/** A scripted-call plan, which is always present when a case builds one. */
type Plan = NonNullable<EffectCase["plan"]>;

/** The names the CLI listed under `key` in its `init` message, or none when the message or the list is absent. */
function initNames(raw: string, key: string): readonly string[] {
  const list = initMessage(raw)?.[key];

  return Array.isArray(list) ? list.filter((name): name is string => typeof name === "string") : [];
}

/** Whether the CLI started, which is what makes a missing name in its `init` message mean something. */
function started(view: Readonly<RunView>): boolean {
  return initNames(view.raw, "tools").length > 0;
}

/** A plan that runs Bash commands one per turn, and then finishes. */
function bashes(...commands: readonly string[]): Plan {
  return ({ results }) => {
    const command = commands[results.length];

    return command === undefined
      ? undefined
      : { tool: "Bash", input: { command, description: "probe" } };
  };
}

/** The model of a subagent step the main conversation starts once the Agent tool is offered, as many times as `count`. */
function spawns(count: number, extra: Readonly<Record<string, unknown>> = {}): Plan {
  return ({ toolNames, results }): Step | undefined =>
    toolNames.includes("Agent") && results.length < count
      ? {
          tool: "Agent",
          input: {
            description: "probe sub",
            prompt: "say hi",
            subagent_type: "general-purpose",
            ...extra,
          },
        }
      : undefined;
}

/** The `anthropic-beta` header of the CLI's own last request. */
function betas(view: Readonly<RunView>): readonly string[] {
  return header(view.request, "anthropic-beta").split(",");
}

/** A model the sub-4.6 alias table does not remap, used to see how the body's thinking is chosen. */
const SONNET_46 = "--model claude-sonnet-4-6";

/** Cases whose effect shows in the CLI's startup message, its requests or what its scripted tools returned. */
export const BATCH_0_CASES: readonly EffectCase[] = [
  {
    covers: ["CLAUDE_CODE_DISABLE_CRON"],
    env: "CLAUDE_CODE_DISABLE_CRON=1",
    shows: (view: Readonly<RunView>): string | undefined => {
      const tools = initNames(view.raw, "tools");

      return started(view) && !tools.includes("CronCreate") ? "no CronCreate tool" : undefined;
    },
  },
  {
    covers: ["CLAUDE_CODE_DISABLE_WORKFLOWS"],
    env: "CLAUDE_CODE_DISABLE_WORKFLOWS=1",
    shows: (view: Readonly<RunView>): string | undefined =>
      started(view) &&
      !initNames(view.raw, "tools").includes("Workflow") &&
      initNames(view.raw, "tools").includes("Bash")
        ? "no Workflow tool"
        : undefined,
  },
  {
    covers: ["CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS"],
    env: "CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS=1",
    shows: (view: Readonly<RunView>): string | undefined =>
      started(view) && initNames(view.raw, "agents").length === 0 ? "no agent types" : undefined,
  },
  {
    covers: ["CLAUDE_CODE_DISABLE_EXPLORE_PLAN_AGENTS"],
    env: "CLAUDE_CODE_DISABLE_EXPLORE_PLAN_AGENTS=1",
    shows: (view: Readonly<RunView>): string | undefined => {
      const agents = initNames(view.raw, "agents");

      return agents.includes("general-purpose") &&
        !agents.includes("Explore") &&
        !agents.includes("Plan")
        ? "no Explore or Plan agent"
        : undefined;
    },
  },
  {
    covers: ["CLAUDE_CODE_SAFE_MODE"],
    env: "CLAUDE_CODE_SAFE_MODE=1",
    shows: (view: Readonly<RunView>): string | undefined => {
      const agents = initNames(view.raw, "agents");

      return agents.includes("general-purpose") && !agents.includes("statusline-setup")
        ? "the statusline-setup agent did not load"
        : undefined;
    },
  },
  {
    covers: ["CLAUDE_CODE_RESTRICTED"],
    env: "CLAUDE_CODE_RESTRICTED=1",
    shows: (view: Readonly<RunView>): string | undefined =>
      initNames(view.raw, "tools").includes("Read") &&
      !initNames(view.raw, "tools").includes("Bash")
        ? "no Bash tool"
        : undefined,
  },
  {
    covers: ["DISABLE_INTERLEAVED_THINKING"],
    env: "DISABLE_INTERLEAVED_THINKING=1",
    shows: (view: Readonly<RunView>): string | undefined =>
      betas(view).includes("claude-code-20250219") &&
      !betas(view).includes("interleaved-thinking-2025-05-14")
        ? "interleaved-thinking beta not sent"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_GATEWAY_HINT_HEADERS"],
    env: "CLAUDE_CODE_GATEWAY_HINT_HEADERS=1",
    shows: ({ request }: Readonly<RunView>): string | undefined =>
      header(request, "x-claude-code-request-class") === "main"
        ? "x-claude-code-request-class header"
        : undefined,
  },
  {
    covers: ["ANTHROPIC_DEFAULT_HAIKU_MODEL"],
    flags: "--model haiku",
    env: "ANTHROPIC_DEFAULT_HAIKU_MODEL=probe-haiku-model",
    shows: ({ request }: Readonly<RunView>): string | undefined =>
      request?.body.model === "probe-haiku-model" ? "haiku alias resolved to it" : undefined,
  },
  {
    covers: ["CLAUDE_CODE_DISABLE_LEGACY_MODEL_REMAP"],
    flags: "--model claude-opus-4-1",
    env: "CLAUDE_CODE_DISABLE_LEGACY_MODEL_REMAP=1",
    shows: ({ request }: Readonly<RunView>): string | undefined =>
      request?.body.model === "claude-opus-4-1" ? "Opus 4.1 kept" : undefined,
  },
  {
    covers: ["CLAUDE_CODE_DISABLE_THINKING"],
    flags: SONNET_46,
    env: "CLAUDE_CODE_DISABLE_THINKING=1",
    shows: ({ request }: Readonly<RunView>): string | undefined =>
      request?.body.model === "claude-sonnet-4-6" && request.body.thinking === undefined
        ? "no thinking parameter"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING"],
    flags: SONNET_46,
    env: "CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING=1",
    shows: ({ request }: Readonly<RunView>): string | undefined => {
      const thinking = request?.body.thinking;

      return typeof thinking === "object" &&
        thinking !== null &&
        Reflect.get(thinking, "type") === "enabled" &&
        typeof Reflect.get(thinking, "budget_tokens") === "number"
        ? "a fixed thinking budget"
        : undefined;
    },
  },
  {
    covers: ["CLAUDE_CODE_PROMPT_CACHE_TTL"],
    env: "CLAUDE_CODE_PROMPT_CACHE_TTL=1h",
    shows: (view: Readonly<RunView>): string | undefined =>
      betas(view).includes("extended-cache-ttl-2025-04-11") ? "extended-cache-ttl beta" : undefined,
  },
  {
    covers: ["ENABLE_PROMPT_CACHING_1H"],
    env: "ENABLE_PROMPT_CACHING_1H=1",
    shows: (view: Readonly<RunView>): string | undefined =>
      betas(view).includes("extended-cache-ttl-2025-04-11") ? "extended-cache-ttl beta" : undefined,
  },
  {
    covers: ["DISABLE_TELEMETRY"],
    // The page's own non-essential-traffic switch also turns analytics off, so the case blanks it and leaves `DISABLE_TELEMETRY=1` as the only thing that can; the control (both blanked) leaves analytics on.
    env: "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=\nDISABLE_TELEMETRY=1",
    shows: ({ raw }: Readonly<RunView>): string | undefined =>
      initMessage(raw)?.["analytics_disabled"] === true ? "analytics off" : undefined,
  },
  {
    covers: ["CLAUDE_CODE_PERFORCE_MODE"],
    env: "CLAUDE_CODE_PERFORCE_MODE=1",
    plan: ({ results }): Step | undefined =>
      [
        {
          tool: "Bash",
          input: { command: "touch /work/ro.txt && chmod 444 /work/ro.txt", description: "probe" },
        },
        { tool: "Write", input: { file_path: "/work/ro.txt", content: "hi" } },
      ][results.length],
    shows: ({ toolResults }: Readonly<RunView>): string | undefined =>
      toolResults.some((result) => result.isError && result.text.includes("p4 edit"))
        ? "a write to a read-only file refused with a p4 edit hint"
        : undefined,
  },
  {
    covers: ["CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR"],
    env: "CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR=1",
    plan: bashes("cd /home && pwd"),
    shows: ({ toolResults }: Readonly<RunView>): string | undefined =>
      toolResults[0]?.text === "/home" ? "no reset notice after a cd" : undefined,
  },
  {
    covers: ["CLAUDE_CODE_SUBAGENT_MODEL_FORCE"],
    env: "CLAUDE_CODE_SUBAGENT_MODEL=probe-forced-model\nCLAUDE_CODE_SUBAGENT_MODEL_FORCE=1",
    plan: spawns(1, { model: "haiku" }),
    shows: ({ requests }: Readonly<RunView>): string | undefined =>
      requests.some((request) => request.body.model === "probe-forced-model")
        ? "the subagent ran on the forced model"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS"],
    env: "CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS=1",
    plan: ({ toolNames, results }): Step | undefined =>
      toolNames.includes("Agent") && results.length < 2
        ? {
            tool: "Agent",
            input: {
              description: "probe bg",
              prompt: "say hi",
              subagent_type: "general-purpose",
              run_in_background: true,
            },
          }
        : undefined,
    shows: ({ toolResults }: Readonly<RunView>): string | undefined =>
      toolResults.some((result) => result.text.includes("Concurrent subagent limit reached"))
        ? "the second subagent refused"
        : undefined,
  },
  {
    covers: ["MAX_STRUCTURED_OUTPUT_RETRIES"],
    flags: `--json-schema '{"type":"object","properties":{"a":{"type":"string"}},"required":["a"]}'`,
    env: "MAX_STRUCTURED_OUTPUT_RETRIES=2",
    plan: () => ({ tool: "StructuredOutput", input: { wrong: 1 } }),
    shows: ({ raw }: Readonly<RunView>): string | undefined =>
      raw.includes("after 2 attempts") ? "gave up after 2 invalid outputs" : undefined,
  },
  {
    covers: ["--add-dir"],
    flags: "--add-dir /home/user",
    shows: ({ raw }: Readonly<RunView>): string | undefined =>
      initNames(raw, "additional_directories").includes("/home/user")
        ? "listed as an additional directory"
        : undefined,
  },
  {
    covers: ["--append-system-prompt-file"],
    // The page seeds /work/a.txt with two known lines, so the system prompt holding both shows the file was read.
    flags: "--append-system-prompt-file /work/a.txt",
    shows: ({ request }: Readonly<RunView>): string | undefined =>
      request?.body.system.includes("alpha line\nsecond line") === true
        ? "the file's text is in the system prompt"
        : undefined,
  },
  {
    covers: ["--include-hook-events"],
    flags: `--settings '{"hooks":{"PreToolUse":[{"matcher":"*","hooks":[{"type":"command","command":"echo ok"}]}]}}' --include-hook-events`,
    plan: bashes("echo 1"),
    shows: ({ raw }: Readonly<RunView>): string | undefined =>
      raw.includes('"subtype":"hook_started"') ? "a hook_started event" : undefined,
  },
  {
    covers: ["--max-budget-usd"],
    flags: "--max-budget-usd 0.0000001",
    plan: bashes("echo 1", "echo 2"),
    shows: ({ raw }: Readonly<RunView>): string | undefined =>
      raw.includes("error_max_budget_usd") ? "stopped at the budget" : undefined,
  },
  {
    covers: ["ANTHROPIC_BEDROCK_SERVICE_TIER"],
    env: "CLAUDE_CODE_USE_BEDROCK=1\nCLAUDE_CODE_SKIP_BEDROCK_AUTH=1\nANTHROPIC_BEDROCK_BASE_URL={mock}\nAWS_REGION=us-east-1\nANTHROPIC_BEDROCK_SERVICE_TIER=flex",
    // The Bedrock route is not `/v1/messages`, so the run's own-turn request is read from every request the mock saw.
    shows: ({ requests }: Readonly<RunView>): string | undefined =>
      requests.some((request) => request.headers["x-amzn-bedrock-service-tier"] === "flex")
        ? "x-amzn-bedrock-service-tier header"
        : undefined,
  },
  {
    covers: ["ANTHROPIC_AWS_API_KEY"],
    env: "CLAUDE_CODE_USE_ANTHROPIC_AWS=1\nANTHROPIC_AWS_BASE_URL={mock}\nANTHROPIC_AWS_WORKSPACE_ID=probe-workspace\nANTHROPIC_AWS_API_KEY=probe-aws-key",
    shows: ({ request }: Readonly<RunView>): string | undefined =>
      request?.auth.apiKey === "probe-aws-key" ? "sent as x-api-key" : undefined,
  },
  {
    covers: ["CLAUDE_CODE_USE_FOUNDRY", "ANTHROPIC_FOUNDRY_AUTH_TOKEN"],
    env: "CLAUDE_CODE_USE_FOUNDRY=1\nANTHROPIC_FOUNDRY_BASE_URL={mock}\nANTHROPIC_FOUNDRY_AUTH_TOKEN=probe-foundry-token",
    shows: ({ request }: Readonly<RunView>): string | undefined =>
      request?.auth.authorization === "Bearer probe-foundry-token"
        ? "sent as a bearer token"
        : undefined,
  },
  {
    covers: ["DISABLE_PROMPT_CACHING_FABLE"],
    flags: "--model fable",
    env: "DISABLE_PROMPT_CACHING_FABLE=1",
    shows: ({ request }: Readonly<RunView>): string | undefined =>
      request?.body.model === "claude-fable-5-2" && request.body.cacheControlCount === 0
        ? "no cache_control markers"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_DISABLE_ATTACHMENTS"],
    prompt: "look at @/work/a.txt",
    env: "CLAUDE_CODE_DISABLE_ATTACHMENTS=1",
    // Expanded, the mention adds a Read call and its result as messages before the prompt; sent as plain text the conversation is the prompt alone.
    shows: ({ request }: Readonly<RunView>): string | undefined =>
      request?.messageCount === 2 ? "the mention was not expanded" : undefined,
  },
];
