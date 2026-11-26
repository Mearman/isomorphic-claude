import { TEXT_REPLY, type Step, type StepContext } from "claude-runtime/testing/mock-server.ts";
import { header, initMessage, type EffectCase, type RunView } from "./types.ts";

/** The session a resumed run picks up: the setup run starts it under this id, so the run after it can name it. */
const RESUMED_SESSION = "5e55a0e0-0000-4000-8000-000000000001";

/** The prompt of the setup run whose conversation `--resume` picks up. */
const EARLIER_PROMPT = "prepare";

/** The stream-json output flags of a print run in exact mode, which the page passes in its default mode. */
const STREAM = "-p --output-format stream-json --verbose";

/** The Bedrock route with the mock as its base URL and AWS signing skipped. */
const BEDROCK =
  "CLAUDE_CODE_USE_BEDROCK=1\nANTHROPIC_BEDROCK_BASE_URL={mock}\nAWS_REGION=us-east-1\nCLAUDE_CODE_SKIP_BEDROCK_AUTH=1\nCLAUDE_CODE_MAX_RETRIES=0";

/** The line the page's raw view puts between a run's standard output and its standard error. */
const STDERR_MARKER = "\n--- stderr ---\n";

/** The lines the run wrote to its standard output, empty ones left out: the page's raw view follows them with the standard error after a marker line. */
function stdoutLines(raw: string): readonly string[] {
  const end = raw.indexOf(STDERR_MARKER);

  return (end === -1 ? raw : raw.slice(0, end)).split("\n").filter((line) => line.trim() !== "");
}

/** The `type` of a line of output that is a JSON object with one, or undefined for any other line. */
function typeOf(line: string): unknown {
  try {
    const value: unknown = JSON.parse(line);

    return typeof value === "object" && value !== null && "type" in value ? value.type : undefined;
  } catch {
    return undefined;
  }
}

/** Turns the advisor tool on without the served flag that otherwise decides it, so the settings that shape it have a tool to act on. */
const ADVISOR_ON = "CLAUDE_CODE_ENABLE_EXPERIMENTAL_ADVISOR_TOOL=1";

/** The question a prompt hook on each submitted prompt asks a model: Claude Code asks it of the small model, for an answer in a JSON schema. */
const HOOK_QUESTION = "PROBE-PROMPT-HOOK";

/** Settings with a prompt hook on every submitted prompt. */
const PROMPT_HOOK = `--settings '{"hooks":{"UserPromptSubmit":[{"hooks":[{"type":"prompt","prompt":"${HOOK_QUESTION} $ARGUMENTS"}]}]}}'`;

/** The request the run's prompt hook made, when it made one. */
function hookRequest(view: Readonly<RunView>): RunView["requests"][number] | undefined {
  return view.requests.find(
    (request) => request.toolCount === 0 && request.messageText.includes(HOOK_QUESTION),
  );
}

/** The model requests of a run, the CLI's own turns and its side requests alike. */
function messages(view: Readonly<RunView>): readonly RunView["requests"][number][] {
  return view.requests.filter((request) => request.url.startsWith("/v1/messages"));
}

/** A plan whose first turn spawns a general-purpose subagent, when the run offers the Agent tool. */
function spawnSubagent({ toolNames, results }: Readonly<StepContext>): Step | undefined {
  return toolNames.includes("Agent") && results.length === 0
    ? {
        tool: "Agent",
        input: { description: "probe", prompt: "say hi", subagent_type: "general-purpose" },
      }
    : undefined;
}

/** What the advisor tool of the run's last turn is configured with, when it offers one. */
function advisorOf(view: Readonly<RunView>): Readonly<Record<string, unknown>> | undefined {
  return view.request?.toolNames.includes("advisor") === true
    ? view.request.toolOptions["advisor"]
    : undefined;
}

/** Cases that show a flag or variable taking effect once the page's own options and defaults are out of the way: the ones the page sets in its default mode, set or removed by the person, and the ones those defaults hid (the page's model, effort and telemetry switches outrank them or keep the feature they act on off). They run in exact mode, where the prompt and the typed flags are the whole argument list, or with the model field empty, or with a typed variable in place of the page's. */
export const EXACT_MODE_CASES: readonly EffectCase[] = [
  {
    covers: ["--print"],
    exact: true,
    flags: "--print",
    shows: ({ raw, status, request }) =>
      status === "exit 0" && request !== undefined && stdoutLines(raw).join("\n") === TEXT_REPLY
        ? "the reply printed as text"
        : undefined,
  },
  {
    covers: ["--output-format"],
    exact: true,
    flags: "-p --output-format json",
    shows: ({ raw }: Readonly<RunView>): string | undefined => {
      const lines = stdoutLines(raw);

      return lines.length === 1 && lines[0] !== undefined && typeOf(lines[0]) === "result"
        ? "one JSON result"
        : undefined;
    },
  },
  {
    covers: ["--verbose"],
    exact: true,
    flags: STREAM,
    shows: ({ raw }) =>
      initMessage(raw) !== undefined && raw.includes('"type":"assistant"')
        ? "the init and assistant messages streamed"
        : undefined,
  },
  {
    covers: ["--include-partial-messages"],
    exact: true,
    flags: `${STREAM} --include-partial-messages`,
    shows: ({ raw }) =>
      stdoutLines(raw).some((line) => typeOf(line) === "stream_event")
        ? "partial stream events"
        : undefined,
  },
  {
    covers: ["--resume"],
    exact: true,
    setup: { flags: `${STREAM} --session-id ${RESUMED_SESSION}`, plan: () => undefined },
    flags: `${STREAM} --resume ${RESUMED_SESSION}`,
    shows: ({ request, raw }) =>
      request?.messageText.includes(EARLIER_PROMPT) === true &&
      raw.includes(`"session_id":"${RESUMED_SESSION}"`)
        ? "the earlier turn carried in the same session"
        : undefined,
  },
  ...(["DISABLE_AUTOUPDATER", "DISABLE_UPDATES"] as const).map((name): EffectCase => ({
    covers: [name],
    // `claude doctor`, a subcommand only exact mode can start, reports whether updates are on and what turned them off.
    exact: true,
    prompt: "",
    flags: "doctor",
    env: `${name}=1`,
    shows: ({ raw }) =>
      raw.includes(`Auto-updates: disabled (set by env: ${name})`)
        ? "doctor reports updates off"
        : undefined,
  })),
  {
    covers: ["CLAUDE_CODE_ALWAYS_ENABLE_EFFORT"],
    // On a route Claude Code does not take to be Anthropic's own (Bedrock here) it sends effort for a model it does not know only when this forces it; with the page's model and effort fields left out, the typed --effort is the only effort.
    exact: true,
    flags: `${STREAM} --model probe-bedrock-model --effort high`,
    env: `${BEDROCK}\nCLAUDE_CODE_ALWAYS_ENABLE_EFFORT=1`,
    bedrockStream: "eventstream",
    shows: ({ requests }) =>
      requests.some(
        (request) => JSON.stringify(request.body.outputConfig ?? null) === '{"effort":"high"}',
      )
        ? "effort sent"
        : undefined,
  },
  {
    covers: ["ANTHROPIC_MODEL"],
    model: "",
    env: "ANTHROPIC_MODEL=probe-env-model",
    shows: ({ request }) => (request?.body.model === "probe-env-model" ? "model" : undefined),
  },
  {
    covers: ["DO_NOT_TRACK"],
    exact: true,
    flags: STREAM,
    env: "DO_NOT_TRACK=1",
    shows: ({ raw }) =>
      initMessage(raw)?.["analytics_disabled"] === true ? "analytics disabled" : undefined,
  },
  {
    covers: ["--advisor"],
    exact: true,
    flags: `${STREAM} --advisor sonnet`,
    env: ADVISOR_ON,
    shows: (view) =>
      advisorOf(view)?.["model"] === "claude-sonnet-5-5" ? "the advisor runs on Sonnet" : undefined,
  },
  {
    covers: ["CLAUDE_CODE_DISABLE_ADVISOR_TOOL"],
    exact: true,
    flags: STREAM,
    env: `${ADVISOR_ON}\nCLAUDE_CODE_DISABLE_ADVISOR_TOOL=1`,
    shows: (view) =>
      view.request !== undefined && advisorOf(view) === undefined
        ? "no advisor tool offered"
        : undefined,
  },
  {
    covers: ["--betas"],
    exact: true,
    // Claude Code passes on only the betas it allows a key to name, of which this is one.
    flags: `${STREAM} --betas context-1m-2025-08-07`,
    shows: ({ request }) =>
      header(request, "anthropic-beta").split(",").includes("context-1m-2025-08-07")
        ? "anthropic-beta"
        : undefined,
  },
  {
    covers: ["ANTHROPIC_SMALL_FAST_MODEL"],
    flags: PROMPT_HOOK,
    env: "ANTHROPIC_SMALL_FAST_MODEL=probe-small-model",
    shows: (view) =>
      hookRequest(view)?.body.model === "probe-small-model"
        ? "the prompt hook asked the small model"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_DISABLE_STRUCTURED_OUTPUTS"],
    flags: PROMPT_HOOK,
    env: "CLAUDE_CODE_DISABLE_STRUCTURED_OUTPUTS=1",
    shows: (view: Readonly<RunView>): string | undefined => {
      const asked = hookRequest(view);
      const format: unknown =
        typeof asked?.body.outputConfig === "object" && asked.body.outputConfig !== null
          ? Reflect.get(asked.body.outputConfig, "format")
          : undefined;

      return asked !== undefined && format === undefined
        ? "the prompt hook asked for no output format"
        : undefined;
    },
  },
  {
    covers: ["CLAUDE_CODE_SUBAGENT_EFFORT"],
    exact: true,
    flags: `${STREAM} --model claude-opus-4-5 --effort high`,
    env: "CLAUDE_CODE_SUBAGENT_EFFORT=low",
    plan: spawnSubagent,
    shows: (view: Readonly<RunView>): string | undefined => {
      const efforts = messages(view).map((request) =>
        JSON.stringify(request.body.outputConfig ?? null),
      );

      return efforts.includes('{"effort":"high"}') && efforts.includes('{"effort":"low"}')
        ? "the subagent's requests at low effort"
        : undefined;
    },
  },
];
