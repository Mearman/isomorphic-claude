import type { Step, StepContext } from "claude-runtime/testing/mock-server.ts";
import { initMessage, type EffectCase, type RunView } from "./types.ts";

/** Settings that register a Setup hook for the `init` matcher, so a run that was asked to run those hooks leaves a mark in its output. */
const SETUP_HOOK = `--settings '{"hooks":{"Setup":[{"matcher":"init","hooks":[{"type":"command","command":"true"}]}]}}'`;

/** The variables that make the AWS client sign in with a throwaway workspace and key, so only its endpoint decides where the request goes. */
const AWS_ENV =
  "CLAUDE_CODE_USE_ANTHROPIC_AWS=1\nANTHROPIC_AWS_WORKSPACE_ID=probe-workspace\nANTHROPIC_AWS_API_KEY=probe-key";

/** The variables that send the Bedrock client to the mock. */
const BEDROCK_ENV =
  "CLAUDE_CODE_USE_BEDROCK=1\nANTHROPIC_BEDROCK_BASE_URL={mock}\nAWS_REGION=us-east-1";

/** The variables that turn on the CLI's OTLP tracing, so a trace context exists to propagate. */
const TELEMETRY_ENV =
  "DISABLE_TELEMETRY=0\nOTEL_EXPORTER_OTLP_PROTOCOL=http/json\nOTEL_EXPORTER_OTLP_ENDPOINT={mock}\nOTEL_TRACES_EXPORTER=otlp";

/** A scripted Bash call. */
function bash(command: string): Step {
  return { tool: "Bash", input: { command, description: "probe" } };
}

/** A plan that makes each of `steps` in turn, one per model turn, then finishes. */
function steps(...calls: readonly Step[]): (context: Readonly<StepContext>) => Step | undefined {
  return (context) => calls[context.results.length];
}

/** The model that makes the CLI offer the thinking budget and the full system prompt, as it does for a real Claude model. */
const CLAUDE_MODEL = "--model claude-sonnet-4-5";

/** A Bash command that prints four hundred lines, about eight thousand characters. */
const LONG_OUTPUT = "i=0; while [ $i -lt 400 ]; do echo line-$i-xxxxxxxxxx; i=$((i+1)); done";

/** The text of the system prompt the CLI sent, empty when it sent none. */
function systemOf(view: Readonly<RunView>): string {
  return view.request?.body.system ?? "";
}

/** Whether the run's last model request carried the Claude Code system prompt, so a missing section is a section the CLI left out and not a request it never made. */
function hasPrompt(view: Readonly<RunView>): boolean {
  return systemOf(view).includes("You are a Claude agent");
}

/** The skills the `init` line lists. */
function skillsOf(view: Readonly<RunView>): readonly unknown[] {
  const skills = initMessage(view.raw)?.["skills"];

  return Array.isArray(skills) ? skills : [];
}

/** The slash commands the `init` line lists. */
function slashCommandsOf(view: Readonly<RunView>): readonly unknown[] {
  const commands = initMessage(view.raw)?.["slash_commands"];

  return Array.isArray(commands) ? commands : [];
}

/** The text of the first scripted tool call's result, empty when there is none. */
function firstResult(view: Readonly<RunView>): string {
  return view.toolResults[0]?.text ?? "";
}

/** The requests that start a conversation of an agent: the CLI's own and each subagent's first turn, which hold two messages and offer tools. */
function firstTurns(view: Readonly<RunView>): readonly Readonly<RunView["requests"][number]>[] {
  return view.requests.filter((request) => request.messageCount === 2 && request.toolCount > 0);
}

/** The phrase for a Bash result far shorter than the eight thousand characters the command prints, or undefined. */
function cutOutput(view: Readonly<RunView>): string | undefined {
  const length = firstResult(view).length;

  return length > 0 && length < 2000
    ? `bash output cut to ${String(length)} characters`
    : undefined;
}

/** The phrase for a run in which the main conversation and one subagent started, and that subagent was not offered the Agent tool, or undefined. */
function shallowAgents(view: Readonly<RunView>): string | undefined {
  const turns = firstTurns(view);

  return turns.length === 2 && turns.some((request) => !request.toolNames.includes("Agent"))
    ? "a subagent was not offered the Agent tool"
    : undefined;
}

/** A plan that launches a subagent from every conversation that can, so the depth of the chain shows. */
function launchAgents(context: Readonly<StepContext>): Step | undefined {
  return context.toolNames.includes("Agent") && context.results.length === 0
    ? {
        tool: "Agent",
        input: { description: "probe", prompt: "say hi", subagent_type: "general-purpose" },
      }
    : undefined;
}

/** A tool call the permission mode, and not the machine, decides: a fetch the model may make only when it is allowed. */
const FETCH: Step = {
  tool: "WebFetch",
  input: { url: "http://127.0.0.1:9/probe", prompt: "probe" },
};

/** Cases for flags and variables that act through the model's request, the init line, the scripted tools or the files the CLI writes. */
export const BATCH_1_CASES: readonly EffectCase[] = [
  {
    covers: ["ANTHROPIC_DEFAULT_SONNET_MODEL"],
    flags: "--model sonnet",
    env: "ANTHROPIC_DEFAULT_SONNET_MODEL=probe-sonnet",
    shows: ({ request }) =>
      request?.body.model === "probe-sonnet" ? "the sonnet alias became the model id" : undefined,
  },
  {
    covers: ["MAX_THINKING_TOKENS"],
    flags: CLAUDE_MODEL,
    env: "MAX_THINKING_TOKENS=2000",
    shows: ({ request }) =>
      JSON.stringify(request?.body.thinking).includes('"budget_tokens":2000')
        ? "thinking budget 2000"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_DISABLE_AUTO_MEMORY"],
    env: "CLAUDE_CODE_DISABLE_AUTO_MEMORY=1",
    shows: (view) =>
      hasPrompt(view) && !systemOf(view).includes("persistent file-based memory")
        ? "no memory section in the system prompt"
        : undefined,
  },
  {
    covers: ["--exclude-dynamic-system-prompt-sections"],
    flags: "--exclude-dynamic-system-prompt-sections",
    shows: (view) =>
      hasPrompt(view) && !systemOf(view).includes("# Session-specific guidance")
        ? "the dynamic sections left the system prompt"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_DISABLE_BUNDLED_SKILLS"],
    env: "CLAUDE_CODE_DISABLE_BUNDLED_SKILLS=1",
    shows: (view) =>
      slashCommandsOf(view).includes("compact") && !skillsOf(view).includes("simplify")
        ? "no bundled skills listed"
        : undefined,
  },
  {
    covers: ["DISABLE_DOCTOR_COMMAND"],
    env: "DISABLE_DOCTOR_COMMAND=1",
    shows: (view) =>
      slashCommandsOf(view).includes("compact") && !slashCommandsOf(view).includes("doctor")
        ? "/doctor not listed"
        : undefined,
  },
  {
    covers: ["ENABLE_TOOL_SEARCH"],
    env: "ENABLE_TOOL_SEARCH=false",
    shows: ({ request }) =>
      request?.toolNames.includes("WebFetch") === true && !request.toolNames.includes("ToolSearch")
        ? "tools loaded up front, no ToolSearch"
        : undefined,
  },
  {
    covers: ["--restricted"],
    flags: "--restricted",
    shows: ({ request }) =>
      request !== undefined && request.toolNames.length > 0 && !request.toolNames.includes("Bash")
        ? "Bash not offered"
        : undefined,
  },
  {
    covers: ["--settings"],
    flags: `--settings '{"permissions":{"deny":["Bash"]}}'`,
    shows: ({ request }) =>
      request !== undefined && request.toolNames.length > 0 && !request.toolNames.includes("Bash")
        ? "the settings denied Bash"
        : undefined,
  },
  {
    covers: ["--permission-mode"],
    flags: "--permission-mode dontAsk",
    shows: ({ raw }) =>
      initMessage(raw)?.["permissionMode"] === "dontAsk" ? "permission mode dontAsk" : undefined,
  },
  {
    covers: ["--allowedTools"],
    flags: "--permission-mode dontAsk --allowedTools WebFetch",
    plan: steps(FETCH),
    shows: (view) =>
      view.toolResults.length > 0 && !firstResult(view).includes("denied because")
        ? "WebFetch was allowed in don't ask mode"
        : undefined,
  },
  {
    covers: ["--max-turns"],
    flags: "--max-turns 1",
    plan: steps(bash("echo a"), bash("echo b"), bash("echo c")),
    shows: ({ status, raw }) =>
      status === "exit 1" && raw.includes('"error_max_turns"')
        ? "stopped at the turn limit"
        : undefined,
  },
  {
    covers: ["BASH_MAX_OUTPUT_LENGTH"],
    env: "BASH_MAX_OUTPUT_LENGTH=500",
    plan: steps(bash(LONG_OUTPUT)),
    shows: (view) => cutOutput(view),
  },
  {
    covers: ["CLAUDE_CODE_DEBUG_LOGS_DIR"],
    flags: "--debug",
    env: "CLAUDE_CODE_DEBUG_LOGS_DIR=/work/probe-debug.log",
    shows: ({ files }) =>
      files.includes("/work/probe-debug.log") && files.includes("[DEBUG]")
        ? "debug log written to the named file"
        : undefined,
  },
  {
    covers: ["--debug-file"],
    flags: "--debug-file /work/probe-debug-flag.log",
    shows: ({ files }) =>
      files.includes("/work/probe-debug-flag.log") && files.includes("[DEBUG]")
        ? "debug log written to the named file"
        : undefined,
  },
  {
    covers: ["--init"],
    flags: `--init ${SETUP_HOOK}`,
    shows: ({ raw }) =>
      raw.includes('"hook_name":"Setup:init"') ? "the Setup init hooks ran" : undefined,
  },
  {
    covers: ["CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH"],
    env: "CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=1",
    plan: launchAgents,
    shows: (view) => shallowAgents(view),
  },
  {
    covers: ["CLAUDE_CODE_DISABLE_FILE_MENTIONS"],
    env: "CLAUDE_CODE_DISABLE_FILE_MENTIONS=1",
    prompt: "look at @/work/a.txt",
    shows: ({ request }) =>
      request?.shape.includes("@-mentioned") === true &&
      !request.shape.includes("Called the Read tool")
        ? "the mention was not expanded"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_MAX_CONTEXT_TOKENS"],
    env: "CLAUDE_CODE_MAX_CONTEXT_TOKENS=3000",
    shows: ({ raw }) =>
      raw.includes('"status":"compacting"')
        ? "the CLI compacted against a 3000 token window"
        : undefined,
  },
  {
    covers: ["--autocompact"],
    flags: "--autocompact 3000",
    shows: ({ status, raw }) =>
      status === "exit 1" && raw.includes("--autocompact <auto|tokens>")
        ? "the CLI rejected a window below 100k"
        : undefined,
  },
  {
    covers: ["--teammate-mode"],
    flags: "--teammate-mode bogus",
    shows: ({ status, raw }) =>
      status === "exit 1" && raw.includes("Allowed choices are auto, tmux, iterm2, in-process")
        ? "the CLI rejected an unknown mode"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_DISABLE_FAST_MODE"],
    env: "CLAUDE_CODE_DISABLE_FAST_MODE=1",
    shows: ({ raw }) =>
      initMessage(raw)?.["fast_mode_disabled_reason"] === "disabled_by_env"
        ? "fast mode disabled by the environment"
        : undefined,
  },
  {
    covers: ["OTEL_LOG_RAW_API_BODIES"],
    env: "OTEL_LOG_RAW_API_BODIES=file:/work/probe-bodies",
    shows: ({ files }) =>
      files.includes("/work/probe-bodies/")
        ? "API bodies written under the named directory"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_USE_ANTHROPIC_AWS"],
    env: "CLAUDE_CODE_USE_ANTHROPIC_AWS=1",
    flags: CLAUDE_MODEL,
    shows: ({ raw }) =>
      raw.includes("ANTHROPIC_AWS_WORKSPACE_ID") ? "the CLI took the AWS client path" : undefined,
  },
  {
    covers: ["CLAUDE_CODE_USE_VERTEX"],
    env: "CLAUDE_CODE_USE_VERTEX=1\nANTHROPIC_VERTEX_BASE_URL={mock}\nANTHROPIC_VERTEX_PROJECT_ID=probe-project\nCLOUD_ML_REGION=probe-region\nCLAUDE_CODE_SKIP_VERTEX_AUTH=1\nCLAUDE_CODE_MAX_RETRIES=0",
    flags: CLAUDE_MODEL,
    shows: ({ requests }) =>
      requests.some((request) => request.url.includes("/publishers/anthropic/models/"))
        ? "the CLI took the Vertex client path"
        : undefined,
  },
  {
    covers: ["CLAUDE_PID"],
    plan: steps(bash("echo PID=$CLAUDE_PID")),
    shows: (view) =>
      /PID=\d+/u.test(firstResult(view)) ? "the Bash subprocess sees the CLI's pid" : undefined,
  },
  {
    covers: ["ANTHROPIC_AWS_BASE_URL"],
    env: `${AWS_ENV}\nANTHROPIC_AWS_BASE_URL={mock}`,
    flags: CLAUDE_MODEL,
    shows: ({ requests }) =>
      requests.some((request) => request.url.startsWith("/v1/messages"))
        ? "the AWS client sent its request to the named URL"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_SKIP_BEDROCK_AUTH"],
    env: `${BEDROCK_ENV}\nCLAUDE_CODE_SKIP_BEDROCK_AUTH=1`,
    flags: CLAUDE_MODEL,
    shows: ({ requests }) =>
      requests.some((request) => request.url.startsWith("/model/"))
        ? "the Bedrock client sent an unsigned request"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_RETRY_WATCHDOG"],
    env: "CLAUDE_CODE_MAX_RETRIES=1\nCLAUDE_CODE_RETRY_WATCHDOG=1",
    flags: CLAUDE_MODEL,
    fault: (attempt) => (attempt <= 4 ? { status: 529 } : undefined),
    shows: ({ status, requests }) =>
      status === "exit 0" && requests.length >= 5
        ? "retried past the retry limit until the model answered"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_PROPAGATE_TRACEPARENT"],
    env: `CLAUDE_CODE_ENABLE_TELEMETRY=1\nCLAUDE_CODE_ENHANCED_TELEMETRY_BETA=1\n${TELEMETRY_ENV}\nCLAUDE_CODE_PROPAGATE_TRACEPARENT=1`,
    shows: ({ request }) =>
      (request?.headers["traceparent"] ?? "").startsWith("00-")
        ? "traceparent header on the model request"
        : undefined,
  },
  {
    covers: ["CLAUDE_ASYNC_AGENT_STALL_TIMEOUT_MS"],
    env: "CLAUDE_ASYNC_AGENT_STALL_TIMEOUT_MS=3000",
    plan: launchAgents,
    fault: (attempt) => (attempt === 2 ? { stallMs: 25_000 } : undefined),
    shows: ({ requests }) =>
      requests.length <= 5 ? "the stalled subagent was given up on" : undefined,
  },
];
