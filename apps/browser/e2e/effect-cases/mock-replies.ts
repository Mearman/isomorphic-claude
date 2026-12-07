import type { RequestSummary, Step, StepContext } from "claude-runtime/testing/mock-server.ts";
import { ACCESS_DENIED, BEDROCK_PROCESS, BEDROCK_SIGNED } from "./routes.ts";
import type { EffectCase, RunView } from "./types.ts";

/** The requests of a run that asked the model to answer a turn: the ones that carry tools. */
function turns({ requests }: Readonly<RunView>): readonly Readonly<RequestSummary>[] {
  return requests.filter((request) => request.toolCount > 0);
}

/** The Bedrock requests of a run that asked a model to stream its reply. */
function streams({ requests }: Readonly<RunView>): readonly Readonly<RequestSummary>[] {
  return requests.filter((request) => request.url.includes("/invoke-with-response-stream"));
}

/** The access key id an AWS signature names, or an empty string. */
function keyId(request: Readonly<RequestSummary>): string {
  return /Credential=([^/]+)\//u.exec(request.auth.authorization ?? "")?.[1] ?? "";
}

/** Whether a request is the plain Bedrock call to the model whose id contains `model`, which the CLI makes at its start to see that the model can be used. */
function probes(request: Readonly<RequestSummary>, model: string): boolean {
  return request.url.includes(model) && request.url.endsWith("/invoke");
}

/** A plan whose one call writes a credential process that runs `script`, and the AWS config file that names it. */
function writesCredentialProcess(
  script: string,
): (context: Readonly<StepContext>) => Step | undefined {
  const quoted = script.replaceAll("'", `'\\''`);

  return ({ results }) =>
    results.length === 0
      ? {
          tool: "Bash",
          input: {
            command: `printf '%s' '${quoted}' > /work/aws-process.sh && printf '[default]\\ncredential_process = /bin/sh /work/aws-process.sh\\n' > /work/aws-config`,
            description: "probe",
          },
        }
      : undefined;
}

/** The flags that leave the choice of model to the CLI, in place of the page's own. */
const DEFAULT_MODEL = "--model default";

/** The Bedrock id, as a request path holds it, of the model the route starts on. */
const FIRST_CHOICE = "claude-opus-5-5/";

/** Cases that show a setting acting on a reply only a taught mock gives: a refusal, an error in the middle of a stream, a model the account cannot use, changing cloud credentials or a full context window. */
export const MOCK_REPLY_CASES: readonly EffectCase[] = [
  {
    covers: ["CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK"],
    // The first refusal is retried on the same model either way; a second one switches to an earlier model unless the fallback is off.
    flags: "--model claude-opus-5-5",
    env: "CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK=1",
    fault: (attempt) => (attempt <= 2 ? { refusal: { category: "cyber" } } : undefined),
    shows: (view) =>
      view.raw.includes('"subtype":"model_refusal_no_fallback"') &&
      turns(view).every((request) => request.body.model === "claude-opus-5-5")
        ? "the refused turn stayed on its model and ended there"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK"],
    env: "CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK=1",
    fault: (attempt) =>
      attempt === 1
        ? { errorMidStream: { type: "api_error", message: "mock stream error" } }
        : undefined,
    shows: (view) =>
      view.status === "exit 1" && turns(view).length === 1
        ? "the failed stream ended the run without a request for a whole reply"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_DISABLE_STREAM_DAMAGE_CHECK"],
    // The mock injects a damaged SSE event name (`content_block_delt`) inside the content block on every streamed reply. Without the variable Claude Code rejects the damaged stream (retrying or failing); with it set to 1 the first streamed turn succeeds directly.
    env: "CLAUDE_CODE_DISABLE_STREAM_DAMAGE_CHECK=1",
    since: "2.1.337",
    fault: () => ({ damagedStreamEvent: true }),
    shows: (view) =>
      view.status === "exit 0" && turns(view).length === 1 && view.raw.includes("scripted-reply-ok")
        ? "the first streamed turn succeeded despite the damaged SSE event name"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_DISABLE_REPLAYED_THINKING_PROBE"],
    // Turn 1 emits a thinking block ahead of a tool call; turn 2 fails with an unrecognised 400 on the gateway. Without the variable Claude Code retries turn 2 with earlier thinking blocks stripped; with it set to 1 every turn-2 request keeps the thinking block.
    flags: "--model claude-sonnet-4-5",
    env: "CLAUDE_CODE_DISABLE_REPLAYED_THINKING_PROBE=1",
    plan: ({ results }) =>
      results.length === 0
        ? {
            tool: "Bash",
            input: { command: "echo hi", description: "probe" },
            thinking: { text: "considering the command", signature: "mock-thinking-signature" },
          }
        : undefined,
    fault: (_attempt, request) =>
      request.toolCount > 0 && request.shape.includes("tool_result")
        ? {
            status: 400,
            error: { type: "invalid_request_error", message: "unrecognised gateway error" },
          }
        : undefined,
    shows: (view: Readonly<RunView>): string | undefined => {
      const followUps = turns(view).filter((request) => request.shape.includes("tool_result"));

      return view.status === "exit 1" &&
        followUps.length > 0 &&
        followUps.every((request) => request.shape.includes("thinking"))
        ? `all ${String(followUps.length)} turn-2 request(s) kept the thinking block without a stripped-thinking probe`
        : undefined;
    },
  },
  {
    covers: ["CLAUDE_CODE_NONSTREAMING_TIMEOUT_RETRIES"],
    // The stream fails, and every whole-reply request that follows is held past the API timeout: by default the CLI tries again once, and at 0 it gives up after the first.
    env: "API_TIMEOUT_MS=3000\nCLAUDE_CODE_MAX_RETRIES=2\nCLAUDE_CODE_NONSTREAMING_TIMEOUT_RETRIES=0",
    fault: (attempt) =>
      attempt === 1
        ? { errorMidStream: { type: "api_error", message: "mock stream error" } }
        : { stallMs: 10_000 },
    shows: (view) =>
      view.status === "exit 1" && turns(view).length === 2
        ? "the one timed-out request for a whole reply was not retried"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK"],
    // The start-up check finds every model usable and the turn is then denied the first choice, which by default moves the turn to an earlier model.
    flags: DEFAULT_MODEL,
    env: `${BEDROCK_SIGNED}\nCLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK=1`,
    bedrockStream: "eventstream",
    fault: (_attempt, request) =>
      request.url.includes(`${FIRST_CHOICE}invoke-with-response-stream`)
        ? ACCESS_DENIED
        : undefined,
    shows: (view) =>
      view.status === "exit 1" && streams(view).length === 1
        ? "the denied turn ended on the model it was denied"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_SKIP_MODEL_ACCESS_MEMORY"],
    // An earlier run at the same address learns that the first choice is denied and saves it; this run reads that and does not ask again, unless the saved answers are skipped.
    flags: DEFAULT_MODEL,
    env: `${BEDROCK_SIGNED}\nCLAUDE_CODE_SKIP_MODEL_ACCESS_MEMORY=1`,
    bedrockStream: "eventstream",
    fault: (_attempt, request) => (request.url.includes(FIRST_CHOICE) ? ACCESS_DENIED : undefined),
    setup: { onCaseMock: true, flags: DEFAULT_MODEL, env: BEDROCK_SIGNED },
    shows: (view) =>
      view.status === "exit 0" && view.requests.some((request) => probes(request, FIRST_CHOICE))
        ? "the run checked again a model an earlier run was denied"
        : undefined,
  },
  {
    covers: ["ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION"],
    // The region of the small model enters the signature of the requests made to it, the start-up check of the Haiku model among them.
    flags: DEFAULT_MODEL,
    env: `${BEDROCK_SIGNED}\nANTHROPIC_SMALL_FAST_MODEL_AWS_REGION=eu-west-1`,
    bedrockStream: "eventstream",
    shows: ({ requests }) =>
      requests.some(
        (request) =>
          request.url.includes("claude-haiku") &&
          request.auth.authorization?.includes("/eu-west-1/bedrock/aws4_request") === true,
      )
        ? "the Haiku request was signed for the small model's region"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_SKIP_AWS_CRED_CACHE"],
    // The credential process counts its own calls into the key id it returns: kept credentials sign both turns with one key, and without the cache each request resolves its own.
    setup: {
      plan: writesCredentialProcess(
        `n=$(($(cat /work/aws-calls 2>/dev/null || echo 0) + 1)); echo $n > /work/aws-calls; printf '{"Version":1,"AccessKeyId":"AKIDMOCK%s","SecretAccessKey":"mock-secret-access-key"}' $n`,
      ),
    },
    env: `${BEDROCK_PROCESS}\nCLAUDE_CODE_SKIP_AWS_CRED_CACHE=1`,
    bedrockStream: "eventstream",
    // The conversation already holds the preparing run's one call, so this run's own call is its second.
    plan: ({ results }) =>
      results.length === 1
        ? { tool: "Bash", input: { command: "echo hi", description: "probe" } }
        : undefined,
    shows: (view) =>
      streams(view).length === 2 && new Set(streams(view).map(keyId)).size === 2
        ? "each turn was signed with newly resolved credentials"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_AWS_CHAIN_RESOLVE_TIMEOUT_MS"],
    // The credential process does more than a millisecond of work before it answers, so the smallest timeout passes first, and the default of a minute never does.
    setup: {
      plan: writesCredentialProcess(
        `seq 1 200000 > /dev/null; printf '{"Version":1,"AccessKeyId":"AKIDMOCK","SecretAccessKey":"mock-secret-access-key"}'`,
      ),
    },
    env: `${BEDROCK_PROCESS}\nCLAUDE_CODE_AWS_CHAIN_RESOLVE_TIMEOUT_MS=1`,
    bedrockStream: "eventstream",
    shows: (view) =>
      view.status === "exit 1" &&
      view.raw.includes("Request timed out") &&
      streams(view).length === 0
        ? "the run gave up resolving credentials before the process answered"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_AUTO_COMPACT_WINDOW"],
    // The window's smallest value is 100000 tokens, so the usage the mock reports lies above that window's threshold and below the model's own.
    flags: "--model claude-sonnet-4-5",
    env: "CLAUDE_CODE_AUTO_COMPACT_WINDOW=100000",
    inputTokens: 120_000,
    plan: ({ results }) =>
      results.length === 0
        ? { tool: "Bash", input: { command: "echo hi", description: "probe" } }
        : undefined,
    shows: ({ raw }) =>
      raw.includes('"status":"compacting"') ? "the CLI compacted at the smaller window" : undefined,
  },
];
