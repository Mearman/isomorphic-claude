import type {
  Fault,
  RequestSummary,
  Step,
  StepContext,
} from "claude-runtime/testing/mock-server.ts";
import { BEDROCK_UNSIGNED } from "./routes.ts";
import { SDK_HOST_LONG_CASES } from "./sdk-host.ts";
import type { EffectCase, RunView } from "./types.ts";

/** The smallest first-byte deadline the CLI accepts; the CLI adds a little for the size of the request. */
const FIRST_BYTE_FLOOR_MS = 10_000;
/** A first byte held long enough that the smallest deadline passes well before it. */
const FIRST_BYTE_STALL_MS = 25_000;
/** The wait the CLI puts under each stream idle deadline: five minutes. */
const IDLE_FLOOR_MS = 300_000;
/** A stream held quiet past the five-minute floor, and well short of the longer deadline a case gives. */
const PAST_IDLE_FLOOR_MS = IDLE_FLOOR_MS + 20_000;
/** The longer idle deadline a case gives, past the stall. */
const LONGER_IDLE_MS = IDLE_FLOOR_MS + 60_000;
/** The time limit of a run that waits out a stall past five minutes. */
const PAST_IDLE_MINUTES = 8;

/** How long the slow MCP server holds its first answer: well past the five seconds a first query waits for it by default. */
const SLOW_SERVER_MS = 15_000;

/** The Bedrock route with its byte watchdog on and the smallest first-byte deadline. */
const FIRST_BYTE_ENV = `${BEDROCK_UNSIGNED}\nCLAUDE_ENABLE_BYTE_WATCHDOG_BEDROCK=1\nCLAUDE_STREAM_FIRST_BYTE_TIMEOUT_MS=${String(FIRST_BYTE_FLOOR_MS)}`;

/** The Bedrock requests of a run that asked a model to stream its reply. */
function streams({ requests }: Readonly<RunView>): readonly Readonly<RequestSummary>[] {
  return requests.filter((request) => request.url.includes("/invoke-with-response-stream"));
}

/** The requests of a run that asked the model to answer a turn. */
function turns({ requests }: Readonly<RunView>): readonly Readonly<RequestSummary>[] {
  return requests.filter((request) => request.toolCount > 0);
}

/** The delays, in milliseconds, the run reported before each retry. */
function retryDelays(raw: string): readonly number[] {
  return [...raw.matchAll(/"subtype":"api_retry"[^\n]*?"retry_delay_ms":(\d+)/gu)].map(
    ([, delay]) => Number(delay),
  );
}

/** A plan that loads the mock's deferred MCP tool when it has to, calls it once and then finishes. */
function callEcho({ toolNames, results }: Readonly<StepContext>): Step | undefined {
  const offered = toolNames.includes("mcp__probe__echo");
  const loaded = results.some((result) => result.text.includes("tool_reference"));
  if (results.length === 0 && !offered) {
    return { tool: "ToolSearch", input: { query: "select:mcp__probe__echo" } };
  }

  return offered && results.length === (loaded ? 1 : 0)
    ? { tool: "mcp__probe__echo", input: {} }
    : undefined;
}

/** A subscription's five-hour usage limit, reached, resetting in an hour: what the API's rate-limit headers say of it. */
function usageLimit(): Fault {
  return {
    status: 429,
    error: { type: "rate_limit_error", message: "mock usage limit" },
    headers: {
      "anthropic-ratelimit-unified-status": "rejected",
      "anthropic-ratelimit-unified-representative-claim": "five_hour",
      "anthropic-ratelimit-unified-reset": String(Math.floor(Date.now() / 1000) + 3600),
    },
  };
}

/** The flags that declare the mock's MCP server and allow its tool. */
const MCP_FLAGS = `--mcp-config '{"mcpServers":{"probe":{"type":"http","url":"{mock}/mcp"}}}' --allowedTools mcp__probe__echo`;

/**
 * Cases that wait on a floor or a timing of the CLI, each with values at or above the floor, so one takes from half a minute to over five minutes. The effects script runs them as a list of their own, in a CI job of their own. Each counts the requests and reports of a run, never how long it took.
 */
export const LONG_CASES: readonly EffectCase[] = [
  {
    covers: ["CLAUDE_STREAM_FIRST_BYTE_TIMEOUT_MS"],
    env: FIRST_BYTE_ENV,
    bedrockStream: "eventstream",
    fault: (_attempt, request) =>
      request.url.includes("/invoke-with-response-stream")
        ? { stallMs: FIRST_BYTE_STALL_MS }
        : undefined,
    shows: (view) =>
      view.status === "exit 1" && view.raw.includes("No response from API")
        ? "a stream with no first byte by the deadline was given up"
        : undefined,
  },
  {
    covers: ["CLAUDE_ENABLE_BYTE_WATCHDOG"],
    env: `${FIRST_BYTE_ENV}\nCLAUDE_ENABLE_BYTE_WATCHDOG=0`,
    bedrockStream: "eventstream",
    fault: (_attempt, request) =>
      request.url.includes("/invoke-with-response-stream")
        ? { stallMs: FIRST_BYTE_STALL_MS }
        : undefined,
    shows: (view) =>
      view.status === "exit 0" && streams(view).length === 1
        ? "with the watchdog off the late first byte was waited for"
        : undefined,
  },
  {
    covers: ["CLAUDE_STREAM_IDLE_TIMEOUT_MS"],
    env: `CLAUDE_STREAM_IDLE_TIMEOUT_MS=${String(LONGER_IDLE_MS)}`,
    minutes: PAST_IDLE_MINUTES,
    fault: (attempt) => (attempt === 1 ? { stallMidStreamMs: PAST_IDLE_FLOOR_MS } : undefined),
    shows: (view) =>
      view.status === "exit 0" && turns(view).length === 1
        ? "a stream quiet for longer than five minutes was waited for"
        : undefined,
  },
  {
    covers: ["CLAUDE_ENABLE_STREAM_WATCHDOG"],
    // The byte watchdog is off in both, so the event watchdog is the only deadline on the quiet stream.
    env: "CLAUDE_ENABLE_BYTE_WATCHDOG=0\nCLAUDE_ENABLE_STREAM_WATCHDOG=0",
    minutes: PAST_IDLE_MINUTES,
    fault: (attempt) => (attempt === 1 ? { stallMidStreamMs: PAST_IDLE_FLOOR_MS } : undefined),
    shows: (view) =>
      view.status === "exit 0" && turns(view).length === 1
        ? "with the watchdog off a stream quiet for longer than five minutes was waited for"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_OVERLOADED_RETRY_MAX_DELAY_MS"],
    // With the base delay at its largest the second wait doubles past the default ceiling, so only a raised ceiling reports a wait that long.
    env: "CLAUDE_CODE_OVERLOADED_RETRY_BASE_DELAY_MS=32000\nCLAUDE_CODE_OVERLOADED_RETRY_MAX_DELAY_MS=128000",
    fault: (attempt) => (attempt <= 2 ? { status: 529 } : undefined),
    shows: ({ raw }) =>
      retryDelays(raw).some((delay) => delay >= 64_000)
        ? "a retry waited longer than the default ceiling allows"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_RETRY_WATCHDOG_USAGE_LIMIT_RECHECK_MS"],
    // A subscription's usage limit that resets in an hour: the run sleeps until then, unless it asks at intervals whether the limit has lifted, here with the smallest interval, a minute. The check counts as non-essential traffic, which the page switches off, so the case switches it on again.
    credential: "oauthToken",
    // Long enough for the first check; without the variable the run sleeps past it.
    minutes: 4,
    env: "CLAUDE_CODE_RETRY_WATCHDOG=1\nCLAUDE_CODE_RETRY_WATCHDOG_USAGE_LIMIT_RECHECK_MS=60000\nCLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=",
    fault: (attempt) => (attempt === 1 ? usageLimit() : undefined),
    shows: (view) =>
      view.status === "exit 0" &&
      view.requests.some((request) => request.body.maxTokens === 1) &&
      turns(view).length === 2
        ? "the run asked whether the limit had lifted and sent the turn again"
        : undefined,
  },
  {
    covers: ["MCP_CONNECT_TIMEOUT_MS"],
    // A first query waits for a server the user's settings mark to always load, by default for five seconds: with a longer wait the server's slow connection is still waited for, and its tool is offered from the first request.
    setup: {
      env: "PROBE_SERVER={caseMock}/mcp",
      plan: ({ results }) =>
        results.length === 0
          ? {
              tool: "Bash",
              input: {
                command: `printf '{"mcpServers":{"probe":{"type":"http","url":"%s","alwaysLoad":true}}}' "$PROBE_SERVER" > /home/user/.claude.json`,
                description: "probe",
              },
            }
          : undefined,
    },
    env: "MCP_CONNECT_TIMEOUT_MS=60000",
    mcp: {
      initializeDelayMs: SLOW_SERVER_MS,
      tools: [{ name: "echo", description: "Echoes.", output: "mcp-echoed" }],
    },
    shows: (view) =>
      turns(view)[0]?.toolNames.includes("mcp__probe__echo") === true
        ? "the first request waited for the always-loaded server's tool"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT"],
    // The CLI looks for idle calls every half minute, so the call is held past the first look.
    flags: MCP_FLAGS,
    env: "CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT=3000",
    mcp: {
      tools: [{ name: "echo", description: "Echoes.", output: "mcp-echoed", delayMs: 45_000 }],
    },
    plan: callEcho,
    shows: ({ toolResults }) =>
      toolResults.some(
        (result) => result.isError && result.text.includes("sent no response or progress"),
      )
        ? "the silent tool call was ended by the idle timeout"
        : undefined,
  },
  {
    covers: ["CLAUDE_AUTO_BACKGROUND_TASKS"],
    // A print run moves a slow tool call to the background only with the variable; the wait before the move is shortened for both.
    flags: MCP_FLAGS,
    env: "CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS=1000\nCLAUDE_AUTO_BACKGROUND_TASKS=1",
    mcp: {
      tools: [{ name: "echo", description: "Echoes.", output: "mcp-echoed", delayMs: 8_000 }],
    },
    plan: callEcho,
    shows: ({ toolResults }) =>
      toolResults.some((result) => result.text.includes("moved to the background"))
        ? "the slow tool call was moved to the background"
        : undefined,
  },
  ...SDK_HOST_LONG_CASES,
];
