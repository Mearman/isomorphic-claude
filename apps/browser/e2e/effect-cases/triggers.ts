import type { RequestSummary, Step, StepContext } from "claude-runtime/testing/mock-server.ts";
import { BEDROCK_UNSIGNED } from "./routes.ts";
import { initMessage, type EffectCase, type RunView } from "./types.ts";

/** The size of the file the transcript case writes through a tool call, which puts the transcript well past the size at which the CLI trims it. */
const BIG_FILE_BYTES = 6_000_000;
/** The size the CLI trims a transcript above. */
const TRANSCRIPT_TRIM_BYTES = 5 * 1024 * 1024;

/** A scripted Bash call. */
function bash(command: string): Step {
  return { tool: "Bash", input: { command, description: "probe" } };
}

/** A plan that makes each of `calls` in turn, one per tool result the conversation holds, then finishes. */
function inTurn(...calls: readonly Step[]): (context: Readonly<StepContext>) => Step | undefined {
  return ({ results }) => calls[results.length];
}

/** The requests of a run that asked the model to answer a turn. */
function turns({ requests }: Readonly<RunView>): readonly Readonly<RequestSummary>[] {
  return requests.filter((request) => request.toolCount > 0);
}

/** What a request asked of the model's reasoning: the effort it named and the type of its thinking. */
function reasoning({ body }: Readonly<RequestSummary>): string {
  return JSON.stringify([body.outputConfig, body.thinking]);
}

/**
 * The case of a variable that declares what a pinned or custom model supports: on the Bedrock route, where the declaration is read, a turn on a model the CLI does not recognise asks for the effort level and adaptive thinking only once they are declared.
 */
function declaresCapabilities(name: string, model: string, pins: string): EffectCase {
  return {
    covers: [name],
    flags: `--model ${model} --effort high`,
    // The page's own effort variable would set the level whatever the model is declared to support, so it is emptied.
    env: `${BEDROCK_UNSIGNED}\nCLAUDE_CODE_EFFORT_LEVEL=\n${pins}\n${name}=effort,thinking,adaptive_thinking`,
    bedrockStream: "eventstream",
    shows: (view) => {
      const [request] = turns(view);

      return request !== undefined &&
        reasoning(request).includes('"effort":"high"') &&
        reasoning(request).includes('"adaptive"')
        ? "the turn asked for the declared effort level and adaptive thinking"
        : undefined;
    },
  };
}

/** The size, in bytes, `wc -c` reported on the first line of a tool result that names a transcript, or undefined when it names none. */
function transcriptBytes(text: string | undefined): number | undefined {
  const size = /^\s*(\d+)\s+\S+\.jsonl/mu.exec(text ?? "")?.[1];

  return size === undefined ? undefined : Number(size);
}

/** Cases that show a setting by driving what it acts on, which a run that only sends a message never reaches. */
export const TRIGGER_CASES: readonly EffectCase[] = [
  declaresCapabilities(
    "ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES",
    "opus",
    "ANTHROPIC_DEFAULT_OPUS_MODEL=probe-opus-id",
  ),
  declaresCapabilities(
    "ANTHROPIC_DEFAULT_HAIKU_MODEL_SUPPORTED_CAPABILITIES",
    "haiku",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL=probe-haiku-id",
  ),
  declaresCapabilities(
    "ANTHROPIC_CUSTOM_MODEL_OPTION_SUPPORTED_CAPABILITIES",
    "probe-custom-id",
    "ANTHROPIC_CUSTOM_MODEL_OPTION=probe-custom-id",
  ),
  {
    covers: ["CLAUDE_CODE_SESSION_ID"],
    // An output: the CLI sets it for the commands it runs, over whatever value the page passes.
    output: true,
    env: "CLAUDE_CODE_SESSION_ID=probe-passed-id",
    plan: inTurn(bash('echo "id=$CLAUDE_CODE_SESSION_ID;"')),
    shows: ({ raw, toolResults }: Readonly<RunView>): string | undefined => {
      const session = initMessage(raw)?.["session_id"];

      return typeof session === "string" && toolResults[0]?.text.includes(`id=${session};`) === true
        ? "a command saw the run's own session id"
        : undefined;
    },
  },
  {
    covers: ["--prompt-suggestions"],
    // A suggestion is asked for only after a conversation of several turns, and counts as non-essential traffic, which the page switches off, so the case switches it on again.
    flags: "--prompt-suggestions",
    env: "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=\nDISABLE_TELEMETRY=",
    plan: inTurn(bash("echo one"), bash("echo two"), bash("echo three")),
    // The mock answers the request for a suggestion with the same text as a turn.
    reply: "run the unit tests next",
    shows: ({ raw }) =>
      raw.includes('"type":"prompt_suggestion"')
        ? "the run ended with a suggested next prompt"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_TRANSCRIPT_LOCAL_GC"],
    // An earlier run leaves a transcript past the trimming size, the real run compacts it, and a later run reads the size left.
    setup: {
      plan: inTurn(
        {
          tool: "Write",
          input: { file_path: "/work/big.txt", content: "x".repeat(BIG_FILE_BYTES) },
        },
        // Calls after the large one put it outside the messages a compaction keeps.
        bash("echo one"),
        bash("echo two"),
      ),
    },
    prompt: "/compact",
    flags: "--continue",
    env: "CLAUDE_CODE_TRANSCRIPT_LOCAL_GC=1",
    after: {
      flags: "--continue",
      // The conversation holds the compaction summary and not the earlier results, so the one call is made while no result names the transcript.
      plan: ({ results }) =>
        results.some((result) => transcriptBytes(result.text) !== undefined)
          ? undefined
          : bash("wc -c /home/user/.claude/projects/-work/*.jsonl"),
    },
    shows: ({ afterResults = [] }: Readonly<RunView>): string | undefined => {
      const bytes = transcriptBytes(afterResults.at(-1)?.text);

      return bytes !== undefined && bytes < TRANSCRIPT_TRIM_BYTES
        ? "the compaction removed the earlier history from a large transcript"
        : undefined;
    },
  },
];
