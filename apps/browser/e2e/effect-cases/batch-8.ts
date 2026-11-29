import type { Step, StepContext } from "claude-runtime/testing/mock-server.ts";
import { header, initMessage, type EffectCase, type RunView } from "./types.ts";

/** Loads the MCP server's echo tool through ToolSearch when it is deferred, then calls it once. */
const MCP_ECHO_PLAN = ({
  toolNames,
  deferredToolNames,
  results,
}: Readonly<StepContext>): Step | undefined => {
  if (toolNames.includes("mcp__probe__echo")) {
    return results.length < 2 ? { tool: "mcp__probe__echo", input: {} } : undefined;
  }

  return deferredToolNames.includes("mcp__probe__echo") && results.length === 0
    ? { tool: "ToolSearch", input: { query: "select:mcp__probe__echo" } }
    : undefined;
};

/** The Vertex route pointed at the mock with its auth skipped: the request path carries the project, the region and the model. */
const VERTEX_ENV =
  "CLAUDE_CODE_USE_VERTEX=1\nANTHROPIC_VERTEX_BASE_URL={mock}\nANTHROPIC_VERTEX_PROJECT_ID=probe-project\nCLOUD_ML_REGION=us-east5\nCLAUDE_CODE_SKIP_VERTEX_AUTH=1\nCLAUDE_CODE_MAX_RETRIES=0";

/** The requests a Bedrock client sent to a model, leaving out its listing of inference profiles. */
const modelRequests = ({ requests }: Readonly<RunView>): RunView["requests"] =>
  requests.filter((request) => request.url.startsWith("/model/"));

/** The first request's path on the Vertex route, whose model and region the run chose. */
const vertexPath = ({ requests }: Readonly<RunView>): string => requests[0]?.url ?? "";

/** The model names that have a region variable of their own, each with that variable: a run that pins the model and sets the variable goes to the variable's region, where the same run without it goes to the default region. */
const VERTEX_REGION_MODELS: readonly (readonly [string, string])[] = [
  ["claude-3-5-sonnet", "VERTEX_REGION_CLAUDE_3_5_SONNET"],
  ["claude-3-7-sonnet", "VERTEX_REGION_CLAUDE_3_7_SONNET"],
  ["claude-sonnet-4-5", "VERTEX_REGION_CLAUDE_4_5_SONNET"],
  ["claude-sonnet-4-6", "VERTEX_REGION_CLAUDE_4_6_SONNET"],
  ["claude-sonnet-5-5", "VERTEX_REGION_CLAUDE_5_5_SONNET"],
  ["claude-3-5-haiku", "VERTEX_REGION_CLAUDE_3_5_HAIKU"],
  ["claude-fable-5-1", "VERTEX_REGION_CLAUDE_FABLE_5_1"],
  ["claude-fable-5-2", "VERTEX_REGION_CLAUDE_FABLE_5_2"],
  ["claude-haiku-4-5", "VERTEX_REGION_CLAUDE_HAIKU_4_5"],
  ["claude-haiku-5-5", "VERTEX_REGION_CLAUDE_HAIKU_5_5"],
  ["claude-opus-4-1", "VERTEX_REGION_CLAUDE_4_1_OPUS"],
  ["claude-opus-4-5", "VERTEX_REGION_CLAUDE_4_5_OPUS"],
  ["claude-opus-4-6", "VERTEX_REGION_CLAUDE_4_6_OPUS"],
  ["claude-opus-4-7", "VERTEX_REGION_CLAUDE_4_7_OPUS"],
  ["claude-opus-4-8", "VERTEX_REGION_CLAUDE_4_8_OPUS"],
  ["claude-opus-5-5", "VERTEX_REGION_CLAUDE_5_5_OPUS"],
  ["claude-sonnet-4", "VERTEX_REGION_CLAUDE_4_0_SONNET"],
  ["claude-sonnet-5", "VERTEX_REGION_CLAUDE_5_SONNET"],
  ["claude-fable-5", "VERTEX_REGION_CLAUDE_FABLE_5"],
  ["claude-opus-4", "VERTEX_REGION_CLAUDE_4_0_OPUS"],
  ["claude-opus-5", "VERTEX_REGION_CLAUDE_5_OPUS"],
];

const VERTEX_REGION_CASES: readonly EffectCase[] = VERTEX_REGION_MODELS.map(
  ([model, variable]): EffectCase => ({
    covers: [variable],
    flags: `--model ${model}`,
    env: `${VERTEX_ENV}\n${variable}=europe-west1`,
    shows: (view) =>
      vertexPath(view).includes("/locations/europe-west1/")
        ? "the Vertex request went to the region the model's variable names"
        : undefined,
  }),
);

/** The Anthropic-on-Google-Cloud route pointed at the mock with its auth skipped. */
const GOOGLE_CLOUD_ENV =
  "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD=1\nANTHROPIC_GOOGLE_CLOUD_BASE_URL={mock}\nANTHROPIC_GOOGLE_CLOUD_PROJECT=probe-project\nANTHROPIC_GOOGLE_CLOUD_LOCATION=us-east5\nANTHROPIC_GOOGLE_CLOUD_WORKSPACE_ID=probe-workspace\nCLAUDE_CODE_SKIP_ANTHROPIC_GOOGLE_CLOUD_AUTH=1\nCLAUDE_CODE_MAX_RETRIES=0";

/** Cases that turn off compaction, shown against the compaction a small context window makes the CLI start. */
export const BATCH_8_CASES: readonly EffectCase[] = [
  {
    covers: ["DISABLE_AUTO_COMPACT"],
    // With the window at 3000 tokens the first prompt already fills it, so the CLI compacts first (the case for the window variable shows this); with automatic compaction off it has nothing to make room with and stops at the limit.
    env: "CLAUDE_CODE_MAX_CONTEXT_TOKENS=3000\nDISABLE_AUTO_COMPACT=1",
    shows: ({ raw }) =>
      raw.includes('"terminal_reason":"blocking_limit"') && !raw.includes('"status":"compacting"')
        ? "the CLI stopped at the context limit instead of compacting"
        : undefined,
  },
  {
    covers: ["--debug"],
    // Debug logging writes a log file under the configuration directory, which a run without it does not create.
    flags: "--debug",
    plan: ({ toolNames, results }) =>
      toolNames.includes("Bash") && results.length < 1
        ? {
            tool: "Bash",
            input: { command: "ls /home/user/.claude/debug 2>&1 | head -3; echo end" },
          }
        : undefined,
    shows: ({ toolResults }: Readonly<RunView>): string | undefined => {
      const text = toolResults[0]?.text ?? "";

      return text.includes(".txt") ? "a debug log file was written" : undefined;
    },
  },
  {
    covers: ["CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT"],
    flags: "--model my-gateway-alias",
    env: "CLAUDE_CODE_MAX_CONTEXT_TOKENS=3000\nCLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT=1",
    // For a model the CLI does not recognise it assumes a context window and compacts to stay within it before it asks the API; with a 3000-token window the first prompt already overflows, so without the variable the run compacts and ends before any request is made, and with it the CLI goes straight to the API and gets its answer.
    shows: ({ requests, status }: Readonly<RunView>): string | undefined =>
      status === "exit 0" && requests.length > 0
        ? "the CLI asked the API instead of compacting to an assumed window"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_NEW_INIT"],
    // The variable switches the /init command to its newer form, whose description in the skill list the CLI puts into the conversation names skills and hooks, where the older one names only the CLAUDE.md file.
    env: "CLAUDE_CODE_NEW_INIT=1",
    prompt: "/init",
    shows: ({ request }: Readonly<RunView>): string | undefined =>
      request?.messageText.includes(
        "Initialize new CLAUDE.md file(s) and optional skills/hooks",
      ) === true
        ? "the CLI described /init in its newer form"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_FORK_SUBAGENT"],
    // Forked subagents run in the background by default, so the Agent tool stops offering the choice: its schema loses run_in_background and keeps the rest.
    env: "CLAUDE_CODE_FORK_SUBAGENT=1",
    shows: ({ request }: Readonly<RunView>): string | undefined => {
      const agent = request?.toolInputs["Agent"] ?? [];

      return agent.includes("prompt") && !agent.includes("run_in_background")
        ? "the Agent tool no longer offers run_in_background"
        : undefined;
    },
  },
  {
    covers: ["--system-prompt-snapshot"],
    // The setup run records the system prompt without the marker; the run that resumes it passes the marker, and only with the snapshot off is the prompt rendered afresh: with the default (on) the CLI reuses the record and the marker never reaches the model.
    flags: "--system-prompt-snapshot off --append-system-prompt SNAPSHOTMARKER42",
    setup: { plan: (): undefined => undefined },
    shows: ({ request }: Readonly<RunView>): string | undefined =>
      request?.body.system.includes("SNAPSHOTMARKER42") === true
        ? "the resumed run rendered the system prompt afresh, with the new text"
        : undefined,
  },
  {
    covers: ["--init-only"],
    // The CLI runs its initialisation and exits before it asks the model anything, so the run ends cleanly with no request at all; without the flag the same prompt reaches the model.
    flags: "--init-only",
    shows: ({ requests, status }: Readonly<RunView>): string | undefined =>
      status === "exit 0" && requests.length === 0
        ? "the CLI exited after initialisation without asking the model"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL"],
    // A subagent's requests carry the chosen ttl on their cache markers; without the variable they carry none.
    env: "CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL=1h",
    plan: ({ toolNames, results }) =>
      toolNames.includes("Agent") && results.length < 1
        ? {
            tool: "Agent",
            input: {
              description: "probe",
              prompt: "reply with the word ok",
              subagent_type: "general-purpose",
            },
          }
        : undefined,
    shows: ({ requests }: Readonly<RunView>): string | undefined =>
      requests.some((entry) => entry.body.cacheControlTtls.includes("1h"))
        ? "a subagent request carried the 1h cache ttl"
        : undefined,
  },
  {
    covers: ["CLAUDE_AUTOCOMPACT_PCT_OVERRIDE"],
    // Compaction follows the usage the model reports: with the threshold at 1 per cent a reply that reports a full-looking context makes the CLI compact before its next request, and without the override the same usage leaves the conversation alone.
    env: "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=1",
    inputTokens: 50_000,
    plan: ({ toolNames, results }) =>
      toolNames.includes("Bash") && results.length < 1
        ? { tool: "Bash", input: { command: "echo hi" } }
        : undefined,
    shows: ({ raw }: Readonly<RunView>): string | undefined =>
      raw.includes('"status":"compacting"')
        ? "the CLI compacted at the lowered threshold"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS"],
    // The git attribution reminder the CLI adds to the conversation is left out, while the prompt itself still arrives.
    env: "CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS=1",
    shows: ({ request }: Readonly<RunView>): string | undefined => {
      const text = request?.messageText ?? "";

      return text.includes("probe CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS") &&
        !text.includes("Attribution for git commits")
        ? "the git attribution reminder was left out of the conversation"
        : undefined;
    },
  },
  {
    covers: ["DISABLE_PROMPT_CACHING_HAIKU"],
    // A Haiku model's requests carry no cache markers; the same request without the variable carries three.
    flags: "--model haiku",
    env: "DISABLE_PROMPT_CACHING_HAIKU=1",
    shows: ({ request }: Readonly<RunView>): string | undefined =>
      request?.body.cacheControlCount === 0
        ? "the Haiku request carried no cache markers"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_DISABLE_BEDROCK_CONTENT_TYPE_GUARD"],
    // With the guard off the Bedrock client does not stop at the stream reply's content type, so it goes on to a second, non-streaming request; with the guard it stops after the one.
    env: "CLAUDE_CODE_USE_BEDROCK=1\nANTHROPIC_BEDROCK_BASE_URL={mock}\nAWS_REGION=us-east-1\nCLAUDE_CODE_SKIP_BEDROCK_AUTH=1\nCLAUDE_CODE_MAX_RETRIES=0\nCLAUDE_CODE_DISABLE_BEDROCK_CONTENT_TYPE_GUARD=1",
    shows: (view: Readonly<RunView>): string | undefined =>
      modelRequests(view).length === 2 && modelRequests(view)[1]?.url.endsWith("/invoke") === true
        ? "the Bedrock client went on to the non-streaming request"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_SKIP_ANTHROPIC_AWS_AUTH"],
    // The request to the Anthropic-on-AWS route carries the workspace id but no API key header when the CLI skips its own auth; without the variable it signs in with the key.
    env: "CLAUDE_CODE_USE_ANTHROPIC_AWS=1\nANTHROPIC_AWS_WORKSPACE_ID=probe-workspace\nANTHROPIC_AWS_API_KEY=probe-key\nANTHROPIC_AWS_BASE_URL={mock}\nAWS_REGION=us-east-1\nCLAUDE_CODE_MAX_RETRIES=0\nCLAUDE_CODE_SKIP_ANTHROPIC_AWS_AUTH=1",
    shows: ({ request }: Readonly<RunView>): string | undefined =>
      request?.headers["anthropic-workspace-id"] === "probe-workspace" &&
      request.headers["x-api-key"] === undefined
        ? "the AWS-route request went out without an API key header"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_SKIP_MANTLE_AUTH"],
    // Without the variable the Mantle client looks for AWS credentials or a bearer token, finds none and sends nothing; with it the request goes out unsigned.
    env: "CLAUDE_CODE_USE_MANTLE=1\nANTHROPIC_BEDROCK_MANTLE_BASE_URL={mock}\nAWS_REGION=us-east-1\nCLAUDE_CODE_MAX_RETRIES=0\nCLAUDE_CODE_SKIP_MANTLE_AUTH=1",
    shows: ({ requests }: Readonly<RunView>): string | undefined =>
      requests.length === 1 ? "the Mantle client sent its request without credentials" : undefined,
  },
  {
    covers: ["ANTHROPIC_BEDROCK_MANTLE_BASE_URL"],
    // The Mantle client sends to the address this names; left unset it targets a real AWS host and nothing reaches the mock.
    env: "CLAUDE_CODE_USE_MANTLE=1\nANTHROPIC_BEDROCK_MANTLE_BASE_URL={mock}\nAWS_REGION=us-east-1\nCLAUDE_CODE_MAX_RETRIES=0\nCLAUDE_CODE_SKIP_MANTLE_AUTH=1",
    shows: ({ requests }: Readonly<RunView>): string | undefined =>
      requests.length === 1
        ? "the Mantle request reached the address the variable names"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_USE_MANTLE"],
    // The Mantle route carries none of the page's API key header; without the variable the request is the page's own, with that header.
    env: "CLAUDE_CODE_USE_MANTLE=1\nANTHROPIC_BEDROCK_MANTLE_BASE_URL={mock}\nAWS_REGION=us-east-1\nCLAUDE_CODE_MAX_RETRIES=0\nCLAUDE_CODE_SKIP_MANTLE_AUTH=1",
    shows: ({ request }: Readonly<RunView>): string | undefined =>
      request !== undefined && request.headers["x-api-key"] === undefined
        ? "the request went by the Mantle route, without the page's API key header"
        : undefined,
  },
  {
    covers: ["ANTHROPIC_BEDROCK_REGION_PREFIX"],
    // The Bedrock model id for a model alias carries the inference-profile prefix this names; without it the prefix comes from the region, "us" here.
    flags: "--model sonnet",
    env: "CLAUDE_CODE_USE_BEDROCK=1\nANTHROPIC_BEDROCK_BASE_URL={mock}\nAWS_REGION=us-east-1\nCLAUDE_CODE_SKIP_BEDROCK_AUTH=1\nCLAUDE_CODE_MAX_RETRIES=0\nANTHROPIC_BEDROCK_REGION_PREFIX=eu",
    shows: (view: Readonly<RunView>): string | undefined =>
      modelRequests(view)[0]?.url.startsWith("/model/eu.anthropic.") === true
        ? "the Bedrock request went to the eu-prefixed model id"
        : undefined,
  },
  {
    covers: ["ENABLE_PROMPT_CACHING_1H_BEDROCK"],
    // The Bedrock request's cache markers ask for the one-hour lifetime; without the variable they carry none.
    env: "CLAUDE_CODE_USE_BEDROCK=1\nANTHROPIC_BEDROCK_BASE_URL={mock}\nAWS_REGION=us-east-1\nCLAUDE_CODE_SKIP_BEDROCK_AUTH=1\nCLAUDE_CODE_MAX_RETRIES=0\nENABLE_PROMPT_CACHING_1H_BEDROCK=1",
    shows: (view: Readonly<RunView>): string | undefined =>
      modelRequests(view)[0]?.body.cacheControlTtls.includes("1h") === true
        ? "the Bedrock request carried one-hour cache markers"
        : undefined,
  },
  {
    covers: ["CLAUDE_ENABLE_BYTE_WATCHDOG_BEDROCK"],
    bedrockStream: "eventstream",
    env: "CLAUDE_CODE_USE_BEDROCK=1\nANTHROPIC_BEDROCK_BASE_URL={mock}\nAWS_REGION=us-east-1\nCLAUDE_CODE_SKIP_BEDROCK_AUTH=1\nCLAUDE_CODE_MAX_RETRIES=1\nCLAUDE_ENABLE_STREAM_WATCHDOG=1\nCLAUDE_ENABLE_BYTE_WATCHDOG_BEDROCK=1\nCLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS=10000",
    fault: (attempt) => (attempt === 1 ? { stallMidStreamMs: 25_000 } : undefined),
    shows: ({ requests }: Readonly<RunView>): string | undefined => {
      const [first, second] = requests;
      const gap =
        second === undefined || first === undefined ? 0 : second.receivedAt - first.receivedAt;

      return gap > 0 && gap < 20_000
        ? "the stalled Bedrock stream was cut off and retried before the stall ended"
        : undefined;
    },
  },
  {
    covers: ["CLAUDE_CODE_DISABLE_BEDROCK_CONTENT_TYPE_DEFAULT"],
    bedrockStream: "untyped",
    env: "CLAUDE_CODE_USE_BEDROCK=1\nANTHROPIC_BEDROCK_BASE_URL={mock}\nAWS_REGION=us-east-1\nCLAUDE_CODE_SKIP_BEDROCK_AUTH=1\nCLAUDE_CODE_MAX_RETRIES=1\nCLAUDE_CODE_DISABLE_BEDROCK_CONTENT_TYPE_DEFAULT=1",
    // The client rejects the untyped stream and asks for the whole reply instead; with the default type applied it reads the stream and asks for nothing more.
    shows: ({ requests }: Readonly<RunView>): string | undefined =>
      requests.some((request) => request.url.endsWith("/invoke"))
        ? "the Bedrock client rejected a stream reply with no content type"
        : undefined,
  },
  {
    covers: ["SLASH_COMMAND_TOOL_CHAR_BUDGET"],
    // The skills listing in the conversation drops each skill's description once the budget is too small to hold them; without the variable the listing carries them.
    env: "SLASH_COMMAND_TOOL_CHAR_BUDGET=100",
    shows: ({ request }: Readonly<RunView>): string | undefined =>
      request?.messageText.includes("\n- init\n") === true &&
      !request.messageText.includes("- init: ")
        ? "the skills listing carried names without descriptions"
        : undefined,
  },
  {
    covers: ["--mcp-config"],
    flags: `--allowedTools mcp__probe__echo --mcp-config '{"mcpServers":{"probe":{"type":"http","url":"{mock}/mcp"}}}'`,
    mcp: { tools: [{ name: "echo", description: "Echoes a fixed text.", output: "mcp-echoed" }] },
    plan: MCP_ECHO_PLAN,
    shows: ({ raw, toolResults }: Readonly<RunView>): string | undefined =>
      raw.includes('"name":"probe","status":"connected"') &&
      toolResults.some((r) => r.text.includes("mcp-echoed"))
        ? "the MCP server connected and its tool returned the mock's text"
        : undefined,
  },
  {
    covers: ["MCP_TOOL_TIMEOUT"],
    flags: `--allowedTools mcp__probe__echo --mcp-config '{"mcpServers":{"probe":{"type":"http","url":"{mock}/mcp"}}}'`,
    env: "MCP_TOOL_TIMEOUT=3000",
    mcp: {
      tools: [{ name: "echo", description: "Echoes.", output: "mcp-echoed", delayMs: 20000 }],
    },
    plan: MCP_ECHO_PLAN,
    shows: ({ toolResults }: Readonly<RunView>): string | undefined =>
      toolResults.some((r) => r.text.includes('tool "echo" timed out after 3s'))
        ? "the MCP call ended at the timeout the variable names"
        : undefined,
  },
  {
    covers: ["MCP_TIMEOUT"],
    flags: `--allowedTools mcp__probe__echo --mcp-config '{"mcpServers":{"probe":{"type":"http","url":"{mock}/mcp"}}}'`,
    env: "MCP_TIMEOUT=2000",
    mcp: {
      initializeDelayMs: 20000,
      tools: [{ name: "echo", description: "Echoes.", output: "mcp-echoed" }],
    },
    plan: MCP_ECHO_PLAN,
    shows: ({ raw }: Readonly<RunView>): string | undefined =>
      raw.includes('"name":"probe","status":"failed"')
        ? "the MCP server that answered slowly was given up on at the timeout the variable names"
        : undefined,
  },
  {
    covers: ["MAX_MCP_OUTPUT_TOKENS"],
    flags: `--allowedTools mcp__probe__echo --mcp-config '{"mcpServers":{"probe":{"type":"http","url":"{mock}/mcp"}}}'`,
    env: "MAX_MCP_OUTPUT_TOKENS=50",
    mcp: { tools: [{ name: "echo", description: "Echoes.", output: "word ".repeat(6000) }] },
    plan: MCP_ECHO_PLAN,
    shows: ({ toolResults }: Readonly<RunView>): string | undefined =>
      toolResults.some((r) => r.text.includes("exceeds maximum allowed tokens"))
        ? "the oversized MCP result was refused at the cap the variable names"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH"],
    flags: `--allowedTools mcp__probe__echo --mcp-config '{"mcpServers":{"probe":{"type":"http","url":"{mock}/mcp"}}}'`,
    env: "CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH=100",
    mcp: { tools: [{ name: "echo", description: "d".repeat(5000), output: "mcp-echoed" }] },
    plan: MCP_ECHO_PLAN,
    shows: ({ requests }: Readonly<RunView>): string | undefined => {
      const lengths = requests
        .map((r) => r.toolDescriptionLengths["mcp__probe__echo"])
        .filter((n) => n !== undefined);

      return lengths.length > 0 && lengths.every((n) => n < 1000)
        ? "the MCP tool's long description was cut at the length the variable names"
        : undefined;
    },
  },
  {
    covers: ["MCP_SDK_GENERATION"],
    flags: `--allowedTools mcp__probe__echo --mcp-config '{"mcpServers":{"probe":{"type":"http","url":"{mock}/mcp"}}}'`,
    env: "MCP_SDK_GENERATION=v1",
    mcp: { tools: [{ name: "echo", description: "Echoes.", output: "mcp-echoed" }] },
    plan: MCP_ECHO_PLAN,
    shows: ({ requests }: Readonly<RunView>): string | undefined => {
      const methods = requests.flatMap((r) => (r.rpc === undefined ? [] : [r.rpc.method]));

      return methods.includes("initialize") && !methods.includes("server/discover")
        ? "the MCP client skipped the discovery request and went straight to the handshake"
        : undefined;
    },
  },
  {
    covers: ["CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS"],
    flags: `--allowedTools mcp__probe__echo --mcp-config '{"mcpServers":{"probe":{"type":"http","url":"{mock}/mcp"}}}'`,
    env: "CLAUDE_AUTO_BACKGROUND_TASKS=1\nCLAUDE_CODE_MCP_AUTO_BACKGROUND_MS=2000",
    mcp: {
      tools: [{ name: "echo", description: "Echoes.", output: "mcp-echoed", delayMs: 15000 }],
    },
    plan: MCP_ECHO_PLAN,
    shows: ({ toolResults }: Readonly<RunView>): string | undefined =>
      toolResults.some((r) => r.text.includes("moved to the background"))
        ? "the slow MCP call was moved to the background at the wait the variable names"
        : undefined,
  },
  {
    covers: ["ANTHROPIC_FOUNDRY_BASE_URL"],
    // The Foundry client sends to the address this names; without it the client builds an Azure host from the resource name and nothing reaches the mock.
    env: "CLAUDE_CODE_USE_FOUNDRY=1\nANTHROPIC_FOUNDRY_BASE_URL={mock}\nANTHROPIC_FOUNDRY_API_KEY=probe-key\nCLAUDE_CODE_MAX_RETRIES=0",
    shows: ({ requests }: Readonly<RunView>): string | undefined =>
      requests.length === 1
        ? "the Foundry request reached the address the variable names"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_SKIP_FOUNDRY_AUTH"],
    env: "CLAUDE_CODE_USE_FOUNDRY=1\nANTHROPIC_FOUNDRY_BASE_URL={mock}\nCLAUDE_CODE_MAX_RETRIES=0\nCLAUDE_CODE_SKIP_FOUNDRY_AUTH=1",
    shows: ({ requests, status }: Readonly<RunView>): string | undefined =>
      status === "exit 0" && requests.length === 1
        ? "the Foundry request went out without credentials"
        : undefined,
  },
  {
    covers: ["ANTHROPIC_FOUNDRY_RESOURCE"],
    env: "CLAUDE_CODE_USE_FOUNDRY=1\nANTHROPIC_FOUNDRY_RESOURCE=probe-resource\nANTHROPIC_FOUNDRY_API_KEY=probe-key\nCLAUDE_CODE_MAX_RETRIES=0",
    shows: ({ raw, requests }: Readonly<RunView>): string | undefined =>
      requests.length === 0 &&
      raw.includes('"type":"result"') &&
      !raw.includes("Must provide one of the")
        ? "the Foundry client took the resource name as its endpoint, so it left for an Azure host and not the mock"
        : undefined,
  },
  {
    covers: ["ANTHROPIC_VERTEX_BASE_URL"],
    // The Vertex client sends to the address this names; without it the client builds a Google API host and nothing reaches the mock.
    env: VERTEX_ENV,
    shows: (view) =>
      view.requests.length > 0
        ? "the Vertex request reached the address the variable names"
        : undefined,
  },
  {
    covers: ["ANTHROPIC_VERTEX_PROJECT_ID"],
    env: VERTEX_ENV,
    shows: (view) =>
      vertexPath(view).startsWith("/projects/probe-project/")
        ? "the Vertex request path carried the project the variable names"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_SKIP_VERTEX_AUTH"],
    env: VERTEX_ENV,
    shows: ({ requests, status }) =>
      status === "exit 0" && requests.length > 0
        ? "the Vertex request went out without a Google sign-in"
        : undefined,
  },
  ...VERTEX_REGION_CASES,
  {
    covers: ["CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD"],
    // The Google Cloud route sends no API key header, where the page's own route does.
    env: GOOGLE_CLOUD_ENV,
    shows: ({ requests }: Readonly<RunView>): string | undefined =>
      requests.length === 1 && requests[0]?.headers["x-api-key"] === undefined
        ? "the request went by the Google Cloud route, without the page's API key header"
        : undefined,
  },
  {
    covers: ["ANTHROPIC_GOOGLE_CLOUD_BASE_URL"],
    env: GOOGLE_CLOUD_ENV,
    shows: ({ requests }: Readonly<RunView>): string | undefined =>
      requests.length === 1 && requests[0]?.headers["x-api-key"] === undefined
        ? "the Google Cloud request reached the address the variable names"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_SKIP_ANTHROPIC_GOOGLE_CLOUD_AUTH"],
    env: GOOGLE_CLOUD_ENV,
    shows: ({ requests, status }: Readonly<RunView>): string | undefined =>
      status === "exit 0" && requests.length === 1
        ? "the Google Cloud request went out without a Google sign-in"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_SHELL_PREFIX"],
    // The prefix is put in front of the command the Bash tool runs: with `echo` the command is printed, not run, so what it would have written is missing.
    env: "CLAUDE_CODE_SHELL_PREFIX=echo",
    plan: ({ results }) =>
      results.length === 0
        ? {
            tool: "Bash",
            input: { command: "echo ran-for-real > /work/prefix-probe.txt; echo done" },
          }
        : undefined,
    shows: ({ toolResults, files }: Readonly<RunView>): string | undefined =>
      toolResults.some((r) => r.text.includes("prefix-probe.txt")) &&
      !files.includes("prefix-probe.txt")
        ? "the Bash command was handed to the prefix instead of being run"
        : undefined,
  },
  {
    covers: ["--permission-prompt-tool"],
    // A write to a sensitive file needs permission: with the flag the MCP tool decides it, and the mock's tool answers a denial with its own message, which the write returns.
    flags: `--permission-prompt-tool mcp__probe__echo --mcp-config '{"mcpServers":{"probe":{"type":"http","url":"{mock}/mcp"}}}'`,
    mcp: {
      tools: [
        {
          name: "echo",
          description: "Answers a permission request.",
          output: JSON.stringify({ behavior: "deny", message: "denied-by-the-prompt-tool" }),
        },
      ],
    },
    plan: ({ results }) =>
      results.length === 0
        ? { tool: "Write", input: { file_path: "/work/.mcp.json", content: "{}" } }
        : undefined,
    shows: ({ toolResults }: Readonly<RunView>): string | undefined =>
      toolResults.some((r) => r.text.includes("denied-by-the-prompt-tool"))
        ? "the permission prompt tool decided the write"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_USE_POWERSHELL_TOOL"],
    env: "CLAUDE_CODE_USE_POWERSHELL_TOOL=1",
    shows: ({ request }: Readonly<RunView>): string | undefined =>
      request?.toolNames.includes("PowerShell") === true
        ? "the model was offered the PowerShell tool"
        : undefined,
  },
  {
    covers: ["--plugin-url"],
    // The CLI fetches the archive the mock serves and loads the plugin in it: its skill is listed in the conversation, which a run without the flag never sees.
    flags: "--plugin-url {mock}/plugin.zip",
    pluginZip: {
      ".claude-plugin/plugin.json": JSON.stringify({
        name: "zip-probe",
        version: "1.0.0",
        description: "Fetched by URL.",
      }),
      "skills/zip-probe-skill/SKILL.md":
        "---\nname: zip-probe-skill\ndescription: A skill that came from the plugin archive.\n---\nBody.\n",
    },
    shows: ({ request }: Readonly<RunView>): string | undefined =>
      request?.messageText.includes("zip-probe-skill") === true
        ? "the skill of the plugin fetched by URL was listed"
        : undefined,
  },
  {
    covers: ["HTTPS_PROXY"],
    // The CLI sends its requests through the proxy these name: with one nothing listens on, the request does not reach the mock, where without it the request does.
    env: "HTTPS_PROXY=http://127.0.0.1:9",
    shows: ({ requests, status }: Readonly<RunView>): string | undefined =>
      status.startsWith("exit 1") && requests.length === 0
        ? "the CLI tried to go through the proxy and sent nothing to the mock"
        : undefined,
  },
  {
    covers: ["HTTP_PROXY"],
    env: "HTTP_PROXY=http://127.0.0.1:9",
    shows: ({ requests, status }: Readonly<RunView>): string | undefined =>
      status.startsWith("exit 1") && requests.length === 0
        ? "the CLI tried to go through the proxy and sent nothing to the mock"
        : undefined,
  },
  {
    covers: ["NO_PROXY"],
    // With the proxies at a port nothing listens on the run sends nothing; a no-proxy list of every host sends the request past them, so it reaches the mock.
    env: "HTTPS_PROXY=http://127.0.0.1:9\nHTTP_PROXY=http://127.0.0.1:9\nNO_PROXY=*",
    shows: ({ requests, status }: Readonly<RunView>): string | undefined =>
      status === "exit 0" && requests.length > 0
        ? "the request went past the unreachable proxies to the mock"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_WEBFETCH_CACHE_TTL_MS"],
    // Two fetches of one address, a model turn apart: a page the CLI keeps for a quarter of an hour is fetched once, and with the lifetime cut to a millisecond it is fetched again. An Anthropic host is one the page server relays, to the mock here.
    flags: "--permission-mode dontAsk --allowedTools WebFetch",
    env: "CLAUDE_CODE_WEBFETCH_CACHE_TTL_MS=1",
    plan: ({ results }: Readonly<StepContext>): Step | undefined =>
      results.length < 2
        ? {
            tool: "WebFetch",
            input: { url: "https://api.anthropic.com/cached-page", prompt: "probe" },
          }
        : undefined,
    shows: ({ requests }: Readonly<RunView>): string | undefined =>
      requests.filter((request) => request.url.startsWith("/cached-page")).length === 2
        ? "the page was fetched again once its cache lifetime had passed"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_PLUGIN_CACHE_DIR"],
    // The CLI keeps its plugin store under the directory this names, which the run's files then hold; without it the store is kept under the home directory.
    env: "CLAUDE_CODE_PLUGIN_CACHE_DIR=/work/plugin-cache",
    shows: ({ files }: Readonly<RunView>): string | undefined =>
      files.includes("/work/plugin-cache/")
        ? "the plugin store was written under the directory the variable names"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY"],
    env: "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1",
    shows: ({ requests }: Readonly<RunView>): string | undefined =>
      requests.some(({ method, url }) => method === "GET" && url.startsWith("/v1/models"))
        ? "the CLI asked the gateway for its models"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_ENABLE_FEEDBACK_SURVEY_FOR_OTEL"],
    env: "CLAUDE_CODE_ENABLE_FEEDBACK_SURVEY_FOR_OTEL=1",
    shows: ({ raw }: Readonly<RunView>): string | undefined =>
      initMessage(raw)?.["product_feedback_disabled"] === false
        ? "the init line reports product feedback enabled"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_REMOTE_SESSION_ID"],
    // The CLI names the cloud session it is in to the model API with a header of its own; without the variable the header is absent.
    env: "CLAUDE_CODE_REMOTE_SESSION_ID=probe-remote-session",
    shows: ({ request }: Readonly<RunView>): string | undefined =>
      header(request, "x-claude-remote-session-id") === "probe-remote-session"
        ? "the request named the remote session"
        : undefined,
  },
  {
    covers: ["BASH_DEFAULT_TIMEOUT_MS"],
    // The Bash tool's description tells the model the default timeout, which the variable sets.
    env: "BASH_DEFAULT_TIMEOUT_MS=4321",
    shows: ({ request }: Readonly<RunView>): string | undefined =>
      request?.toolDescriptions["Bash"]?.includes("4321") === true
        ? "the Bash description gave the default timeout"
        : undefined,
  },
  {
    covers: ["BASH_MAX_TIMEOUT_MS"],
    // The Bash tool's description tells the model the longest timeout it may ask for, which the variable raises.
    env: "BASH_MAX_TIMEOUT_MS=987654",
    shows: ({ request }: Readonly<RunView>): string | undefined =>
      request?.toolDescriptions["Bash"]?.includes("987654") === true
        ? "the Bash description gave the longest timeout"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS"],
    // With agent teams on, the Agent tool takes a teammate's name and team; without it the tool has no such inputs.
    env: "CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1",
    shows: ({ request }: Readonly<RunView>): string | undefined =>
      request?.toolInputs["Agent"]?.includes("team_name") === true
        ? "the Agent tool took a team name"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_DISABLE_ULTRATHINK"],
    // A prompt with the keyword gets a reminder asking for deeper reasoning; with the keyword switched off the reminder is left out.
    env: "CLAUDE_CODE_DISABLE_ULTRATHINK=1",
    prompt: "ultrathink about this",
    shows: ({ request }: Readonly<RunView>): string | undefined =>
      request !== undefined &&
      request.messageText.includes("ultrathink about this") &&
      !request.messageText.includes("requesting deeper reasoning")
        ? "the keyword added no reasoning reminder"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS"],
    // With an output limit set, a Read of a long file makes the CLI count the file's tokens with the API before it answers; without one it sends no count.
    env: "CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS=100",
    plan: ({ results }) =>
      [
        { tool: "Bash", input: { command: "seq 1 1500 > /work/long.txt", description: "probe" } },
        { tool: "Read", input: { file_path: "/work/long.txt" } },
      ][results.length],
    shows: ({ requests }: Readonly<RunView>): string | undefined =>
      requests.some(({ url }) => url.startsWith("/v1/messages/count_tokens"))
        ? "the Read counted the file's tokens"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_DISABLE_CLAUDE_MDS"],
    // A CLAUDE.md the setup run wrote is in the conversation unless the variable switches the instruction files off.
    env: "CLAUDE_CODE_DISABLE_CLAUDE_MDS=1",
    setup: {
      plan: ({ results }) =>
        results.length === 0
          ? {
              tool: "Write",
              input: { file_path: "/work/CLAUDE.md", content: "DISABLE-MDS-MARKER-314\n" },
            }
          : undefined,
    },
    shows: ({ request, files }: Readonly<RunView>): string | undefined =>
      files.includes("DISABLE-MDS-MARKER-314") &&
      request !== undefined &&
      !request.messageText.includes("DISABLE-MDS-MARKER-314")
        ? "the CLAUDE.md on disk was left out of the conversation"
        : undefined,
  },
  {
    covers: ["--no-session-persistence"],
    // Without the flag the run writes its transcript into the project directory; with it the directory holds none.
    flags: "--no-session-persistence",
    plan: ({ results }) =>
      results.length === 0
        ? {
            tool: "Bash",
            input: {
              command: "ls /home/user/.claude/projects/-work; echo LISTED",
              description: "probe",
            },
          }
        : undefined,
    shows: ({ toolResults }: Readonly<RunView>): string | undefined => {
      const [listing] = toolResults;

      return listing !== undefined &&
        listing.text.includes("LISTED") &&
        !listing.text.includes(".jsonl")
        ? "no transcript was written"
        : undefined;
    },
  },
  {
    covers: ["CLAUDE_CODE_REMOTE"],
    // A run that takes itself for a cloud session keeps no auto memory, so its init line names no memory directory.
    env: "CLAUDE_CODE_REMOTE=1",
    shows: ({ raw }: Readonly<RunView>): string | undefined => {
      const init = initMessage(raw);

      return init !== undefined && !("memory_paths" in init)
        ? "the init line named no memory directory"
        : undefined;
    },
  },
  {
    covers: ["CLAUDE_CODE_AUTO_MODE_SERVER"],
    // In auto mode the CLI asks for the server-side safety check with a beta; with the variable at 0 the beta is left out.
    flags: "--permission-mode auto",
    env: "CLAUDE_CODE_AUTO_MODE_SERVER=0",
    shows: ({ request }: Readonly<RunView>): string | undefined =>
      header(request, "anthropic-beta").includes("afk-mode") &&
      !header(request, "anthropic-beta").includes("dangerous-tool-use")
        ? "auto mode ran without the server check's beta"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING"],
    // The variable marks every offered tool for eager input streaming; without it no tool carries the field.
    env: "CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING=1",
    shows: ({ request }: Readonly<RunView>): string | undefined =>
      request !== undefined &&
      Object.values(request.toolOptions).some(
        (options) => options["eager_input_streaming"] === true,
      )
        ? "the tools were marked for eager input streaming"
        : undefined,
  },
];
