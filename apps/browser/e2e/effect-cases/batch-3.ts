import type { Step, StepContext } from "claude-runtime/testing/mock-server.ts";
import { header, initMessage, type EffectCase, type RunView } from "./types.ts";

/** A scripted-call plan, which is always present when a case builds one. */
type Plan = NonNullable<EffectCase["plan"]>;

/** A plan that runs one Bash command and then finishes. */
function bash(command: string): Plan {
  return ({ results }) =>
    results.length === 0 ? { tool: "Bash", input: { command, description: "probe" } } : undefined;
}

/** A plan that starts one subagent once the Agent tool is offered, and then finishes. */
const SPAWN_SUBAGENT: Plan = ({ toolNames, results }): Step | undefined =>
  toolNames.includes("Agent") && results.length === 0
    ? {
        tool: "Agent",
        input: { description: "probe sub", prompt: "say hi", subagent_type: "general-purpose" },
      }
    : undefined;

/** The names of the slash commands the CLI started with. */
function slashCommands(raw: string): readonly string[] {
  const list = initMessage(raw)?.["slash_commands"];

  return Array.isArray(list) ? list.filter((name): name is string => typeof name === "string") : [];
}

/** The names of the tools the CLI started with. */
function startedTools(raw: string): readonly string[] {
  const list = initMessage(raw)?.["tools"];

  return Array.isArray(list) ? list.filter((name): name is string => typeof name === "string") : [];
}

/** The text a scripted Bash call returned first, or an empty string. */
function firstResult(view: Readonly<RunView>): string {
  return view.toolResults[0]?.text ?? "";
}

/** How many output lines are a subagent's own messages: an assistant or user message whose `parent_tool_use_id` names the tool call that started it. */
function subagentMessages(raw: string): number {
  return raw
    .split("\n")
    .filter((line) => /^\{"type":"(?:assistant|user)",.*"parent_tool_use_id":"toolu/u.test(line))
    .length;
}

/** How many tool results the cap case waits for: the ToolSearch that loads WebSearch, then more searches than the cap it sets. */
const WEB_SEARCHES = 3;

/** A model that makes the CLI send the markers and fields it sends for a real Claude model. */
const CLAUDE_MODEL = "--model claude-sonnet-4-5";

/** The marker the system prompt of the full (not the short) form holds. */
const FULL_PROMPT_MARKER = "# Doing tasks";

/** A bare host and port, which is not a complete proxy URL. */
const SCHEMELESS_PROXY = "HTTPS_PROXY=127.0.0.1:9";

/** The path a `rm -rf` is refused for, and that the in-browser machine may remove. */
const CRITICAL_PATH = "/etc";

/** Cases whose effect shows in the request, the init message, the tool results or the output. */
export const BATCH_3_CASES: readonly EffectCase[] = [
  {
    covers: ["CLAUDE_CODE_ATTRIBUTION_HEADER"],
    env: "CLAUDE_CODE_ATTRIBUTION_HEADER=0",
    shows: ({ request }) =>
      request !== undefined &&
      request.body.system !== "" &&
      !request.body.system.includes("x-anthropic-billing-header")
        ? "no attribution block in the system prompt"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_DISABLE_1M_CONTEXT"],
    flags: "--model probe-model[1m]",
    env: "CLAUDE_CODE_DISABLE_1M_CONTEXT=1",
    shows: ({ request }) =>
      request?.body.model === "probe-model" &&
      !header(request, "anthropic-beta").includes("context-1m")
        ? "1M context beta not sent for a [1m] model"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS"],
    env: "CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1",
    shows: ({ request }: Readonly<RunView>): string | undefined => {
      const betas = header(request, "anthropic-beta");

      return betas.includes("claude-code-20250219") &&
        !betas.includes("context-management") &&
        !betas.includes("advanced-tool-use")
        ? "pre-release betas stripped"
        : undefined;
    },
  },
  {
    covers: ["CLAUDE_CODE_EXTRA_BODY"],
    env: 'CLAUDE_CODE_EXTRA_BODY={"temperature":0.123}',
    shows: ({ request }) =>
      request?.body.temperature === 0.123 ? "temperature merged into the request body" : undefined,
  },
  {
    covers: ["CLAUDE_CODE_DISABLE_WEB_FETCH"],
    env: "CLAUDE_CODE_DISABLE_WEB_FETCH=1",
    shows: ({ raw }: Readonly<RunView>): string | undefined => {
      const tools = startedTools(raw);

      return tools.includes("WebSearch") && !tools.includes("WebFetch")
        ? "WebFetch gone, WebSearch kept"
        : undefined;
    },
  },
  {
    covers: ["CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS"],
    env: "CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1",
    shows: ({ raw }) =>
      raw.includes('"subtype":"session_state_changed"')
        ? "session_state_changed messages"
        : undefined,
  },
  {
    covers: ["DISABLE_COMPACT"],
    env: "DISABLE_COMPACT=1",
    shows: ({ raw }: Readonly<RunView>): string | undefined => {
      const commands = slashCommands(raw);

      return commands.length > 0 && !commands.includes("compact")
        ? "no compact slash command"
        : undefined;
    },
  },
  {
    covers: ["CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT"],
    env: "CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT=0",
    shows: ({ request }) =>
      request?.body.system.includes(FULL_PROMPT_MARKER) === true ? "full system prompt" : undefined,
  },
  {
    covers: ["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"],
    env: "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1",
    shows: ({ request, requests }) =>
      request !== undefined && !requests.some((seen) => seen.url.startsWith("/api/hello"))
        ? "no availability request to the API"
        : undefined,
  },
  {
    covers: ["--system-prompt-file"],
    flags: "--system-prompt-file /work/a.txt",
    shows: ({ request }) =>
      request?.body.system.includes("second line") === true
        ? "system prompt read from the file"
        : undefined,
  },
  {
    covers: ["ANTHROPIC_DEFAULT_OPUS_MODEL"],
    flags: "--model opus",
    env: "ANTHROPIC_DEFAULT_OPUS_MODEL=probe-opus-model",
    shows: ({ request }) =>
      request?.body.model === "probe-opus-model" ? "opus alias resolved to it" : undefined,
  },
  {
    covers: ["CLAUDE_CODE_PROJECT_DIR_NAME"],
    env: "CLAUDE_CONFIG_DIR=/work/probe-config\nCLAUDE_CODE_PROJECT_DIR_NAME=probe-project",
    shows: ({ raw }: Readonly<RunView>): string | undefined => {
      const paths = initMessage(raw)?.["memory_paths"];
      const auto: unknown =
        typeof paths === "object" && paths !== null ? Reflect.get(paths, "auto") : undefined;

      return typeof auto === "string" && auto.endsWith("/projects/probe-project/memory/")
        ? "memory path under the named project directory"
        : undefined;
    },
  },
  {
    covers: ["CLAUDE_CODE_CHILD_SESSION"],
    plan: bash('echo "child=[$CLAUDE_CODE_CHILD_SESSION]"'),
    shows: (view) =>
      firstResult(view).includes("child=[1]") ? "set to 1 in the Bash subprocess" : undefined,
  },
  {
    covers: ["CLAUDE_EFFORT"],
    env: "CLAUDE_CODE_EFFORT_LEVEL=high",
    plan: bash('echo "effort=[$CLAUDE_EFFORT]"'),
    shows: (view) =>
      firstResult(view).includes("effort=[high]") ? "set from the effort level" : undefined,
  },
  {
    covers: ["--effort"],
    flags: "--effort high --model claude-opus-5-5",
    env: "CLAUDE_CODE_EFFORT_LEVEL=",
    plan: bash('echo "effort=[$CLAUDE_EFFORT]"'),
    shows: (view) =>
      firstResult(view).includes("effort=[high]") ? "the effort level the flag names" : undefined,
  },
  {
    covers: ["CLAUDE_ENV_FILE"],
    env: "CLAUDE_ENV_FILE=/work/probe-env.sh",
    plan: ({ results }: Readonly<StepContext>): Step | undefined => {
      const steps: readonly Step[] = [
        {
          tool: "Write",
          input: {
            file_path: "/work/probe-env.sh",
            content: "export PROBE_FROM_ENV_FILE=loaded\n",
          },
        },
        {
          tool: "Bash",
          input: { command: 'echo "value=[$PROBE_FROM_ENV_FILE]"', description: "probe" },
        },
      ];

      return steps[results.length];
    },
    shows: ({ toolResults }) =>
      toolResults.at(-1)?.text.includes("value=[loaded]") === true
        ? "the file ran before the Bash command"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_TMPDIR"],
    env: "CLAUDE_CODE_TMPDIR=/work/probe-tmp",
    plan: bash("ls /work/probe-tmp"),
    shows: (view) =>
      view.toolResults[0]?.isError === false && firstResult(view).includes("claude-")
        ? "per-user directory made under it"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_DISABLE_INLINE_SHELL_RM_PROMPT"],
    env: "CLAUDE_CODE_DISABLE_INLINE_SHELL_RM_PROMPT=1",
    plan: bash(`bash -c 'rm -rf ${CRITICAL_PATH}'`),
    shows: (view) =>
      view.toolResults[0]?.isError === false
        ? "inline rm of a critical path not refused"
        : undefined,
  },
  {
    covers: [
      "--dangerously-skip-permissions",
      "CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS",
    ],
    flags: "--dangerously-skip-permissions",
    env: "CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS=1",
    plan: bash(`rm -rf ${CRITICAL_PATH}`),
    shows: ({ raw, toolResults }) =>
      initMessage(raw)?.["permissionMode"] === "bypassPermissions" &&
      toolResults[0]?.isError === false
        ? "bypass mode, and rm of a critical path not refused"
        : undefined,
  },
  {
    covers: ["--agents"],
    flags: `--agents '{"probe-agent":{"description":"a probe agent","prompt":"be a probe"}}'`,
    shows: ({ raw }: Readonly<RunView>): string | undefined => {
      const agents = initMessage(raw)?.["agents"];

      return Array.isArray(agents) && agents.includes("probe-agent")
        ? "probe-agent listed"
        : undefined;
    },
  },
  {
    covers: ["--session-id"],
    flags: "--session-id 11111111-2222-4333-8444-555555555555",
    shows: ({ raw }) =>
      initMessage(raw)?.["session_id"] === "11111111-2222-4333-8444-555555555555"
        ? "session id as given"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_SUBAGENT_MODEL"],
    env: "CLAUDE_CODE_SUBAGENT_MODEL=probe-subagent-model",
    plan: SPAWN_SUBAGENT,
    shows: ({ requests }) =>
      requests.some((seen) => seen.body.model === "probe-subagent-model")
        ? "the subagent asked for that model"
        : undefined,
  },
  {
    covers: ["--append-subagent-system-prompt-file"],
    flags: "--append-subagent-system-prompt-file /work/a.txt",
    plan: SPAWN_SUBAGENT,
    shows: ({ requests }) =>
      requests.some((seen) => seen.toolCount < 14 && seen.body.system.includes("alpha line"))
        ? "the subagent's system prompt holds the file"
        : undefined,
  },
  {
    covers: ["--forward-subagent-text"],
    flags: "--forward-subagent-text",
    plan: SPAWN_SUBAGENT,
    shows: ({ raw }) => (subagentMessages(raw) > 3 ? "subagent messages in the output" : undefined),
  },
  {
    covers: ["CLAUDE_CODE_FORWARD_SUBAGENT_TEXT"],
    env: "CLAUDE_CODE_FORWARD_SUBAGENT_TEXT=1",
    plan: SPAWN_SUBAGENT,
    shows: ({ raw }) => (subagentMessages(raw) > 3 ? "subagent messages in the output" : undefined),
  },
  {
    covers: ["CLAUDE_CODE_MAX_WEB_SEARCHES_PER_SESSION"],
    flags: "--allowedTools WebSearch",
    env: "CLAUDE_CODE_MAX_WEB_SEARCHES_PER_SESSION=1",
    plan: ({ toolNames, results }: Readonly<StepContext>): Step | undefined => {
      if (!toolNames.includes("WebSearch")) {
        return results.length === 0
          ? { tool: "ToolSearch", input: { query: "select:WebSearch" } }
          : undefined;
      }

      return results.length < WEB_SEARCHES
        ? { tool: "WebSearch", input: { query: `probe ${String(results.length)}` } }
        : undefined;
    },
    shows: ({ toolResults }) =>
      toolResults.some((result) => result.text.includes("web search budget is used up"))
        ? "a search past the cap was not performed"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_DISABLE_PROXY_SCHEME_REPAIR"],
    env: `${SCHEMELESS_PROXY}\nCLAUDE_CODE_DISABLE_PROXY_SCHEME_REPAIR=1`,
    shows: ({ raw }) =>
      raw.includes("Invalid proxy URL in HTTPS_PROXY")
        ? "stopped at startup on the bare proxy"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_OTEL_DIAG_STDERR"],
    env: [
      "CLAUDE_CODE_ENABLE_TELEMETRY=1",
      "DISABLE_TELEMETRY=",
      "OTEL_METRICS_EXPORTER=otlp",
      "OTEL_EXPORTER_OTLP_PROTOCOL=http/json",
      "OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:9",
      "OTEL_METRIC_EXPORT_INTERVAL=1000",
      "CLAUDE_CODE_OTEL_DIAG_STDERR=1",
    ].join("\n"),
    plan: bash("echo hi"),
    shows: ({ raw }) => (raw.includes("OTEL diag error") ? "exporter error on stderr" : undefined),
  },
  {
    covers: ["CLAUDE_CODE_MAX_RETRIES"],
    flags: CLAUDE_MODEL,
    env: "CLAUDE_CODE_MAX_RETRIES=1",
    fault: (attempt) => (attempt <= 3 ? { status: 500 } : undefined),
    shows: ({ status, requests }) =>
      status === "exit 1" &&
      requests.filter((seen) => seen.url.startsWith("/v1/messages")).length === 2
        ? "one retry, then the run failed"
        : undefined,
  },
  {
    covers: ["DISABLE_PROMPT_CACHING"],
    flags: CLAUDE_MODEL,
    env: "DISABLE_PROMPT_CACHING=1",
    shows: ({ request }) =>
      request?.body.cacheControlCount === 0 ? "no cache_control markers" : undefined,
  },
  {
    covers: ["DISABLE_PROMPT_CACHING_SONNET"],
    flags: "--model sonnet",
    env: "DISABLE_PROMPT_CACHING_SONNET=1",
    shows: ({ request }) =>
      request?.body.model?.startsWith("claude-sonnet") === true &&
      request.body.cacheControlCount === 0
        ? "no cache_control markers on the default Sonnet model"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_USE_BEDROCK", "ANTHROPIC_BEDROCK_BASE_URL"],
    flags: CLAUDE_MODEL,
    env: "CLAUDE_CODE_USE_BEDROCK=1\nANTHROPIC_BEDROCK_BASE_URL={mock}\nAWS_REGION=us-east-1\nCLAUDE_CODE_SKIP_BEDROCK_AUTH=1\nCLAUDE_CODE_MAX_RETRIES=0",
    shows: ({ requests }) =>
      requests.some((seen) => seen.url.startsWith("/model/"))
        ? "a Bedrock request reached the named base URL"
        : undefined,
  },
  {
    covers: ["AWS_BEARER_TOKEN_BEDROCK"],
    flags: CLAUDE_MODEL,
    env: "CLAUDE_CODE_USE_BEDROCK=1\nANTHROPIC_BEDROCK_BASE_URL={mock}\nAWS_REGION=us-east-1\nAWS_BEARER_TOKEN_BEDROCK=probe-bearer\nCLAUDE_CODE_MAX_RETRIES=0",
    shows: ({ requests }) =>
      requests.some(
        (seen) =>
          seen.url.startsWith("/model/") && seen.auth.authorization === "Bearer probe-bearer",
      )
        ? "the Bedrock request carried the bearer token"
        : undefined,
  },
  {
    covers: ["ANTHROPIC_FOUNDRY_API_KEY"],
    flags: CLAUDE_MODEL,
    env: "CLAUDE_CODE_USE_FOUNDRY=1\nANTHROPIC_FOUNDRY_BASE_URL={mock}\nANTHROPIC_FOUNDRY_API_KEY=probe-foundry-key\nCLAUDE_CODE_MAX_RETRIES=0",
    shows: ({ request }) =>
      request?.auth.apiKey === "probe-foundry-key"
        ? "the Foundry request carried the key"
        : undefined,
  },
  {
    covers: ["--plugin-dir"],
    flags: "--plugin-dir /work/probe-plugin-dir",
    setup: {
      plan: ({ results }: Readonly<StepContext>): Step | undefined =>
        results.length === 0
          ? {
              tool: "Write",
              input: {
                file_path: "/work/probe-plugin-dir/.claude-plugin/plugin.json",
                content: '{"name":"probe-plugin","version":"1.0.0"}\n',
              },
            }
          : undefined,
    },
    shows: ({ raw }: Readonly<RunView>): string | undefined => {
      const plugins = initMessage(raw)?.["plugins"];

      return Array.isArray(plugins) && JSON.stringify(plugins).includes("probe-plugin")
        ? "the plugin directory was loaded"
        : undefined;
    },
  },
];
