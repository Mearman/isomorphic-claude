import type { Step, StepContext } from "claude-runtime/testing/mock-server.ts";
import { initMessage, type EffectCase, type RunView } from "./types.ts";

/** The flags of an exact-mode run the page hosts: stream-json both ways and the permission requests sent to the page, with none of the page's own permission mode or allowed tools, so a tool call asks. */
const HOSTED_EXACT =
  "-p --input-format stream-json --output-format stream-json --verbose --permission-prompt-tool stdio";

/** A plan that makes `call` once, then finishes. */
function once(call: Step): (context: Readonly<StepContext>) => Step | undefined {
  return (context) => (context.results.length === 0 ? call : undefined);
}

/** A Write inside the working directory, which asks for permission outside the page's own permission mode. */
const WRITE = once({ tool: "Write", input: { file_path: "/work/hosted.txt", content: "x" } });

/** The lines of a run's raw output that parse as JSON objects. */
function lines(raw: string): readonly Readonly<Record<string, unknown>>[] {
  return raw.split("\n").flatMap((text) => {
    if (!text.startsWith("{")) return [];
    try {
      const value: unknown = JSON.parse(text);

      return typeof value === "object" && value !== null
        ? [Object.fromEntries(Object.entries(value))]
        : [];
    } catch {
      return [];
    }
  });
}

/** The result messages of a run: one for each message the CLI answered. */
function results(raw: string): readonly Readonly<Record<string, unknown>>[] {
  return lines(raw).filter((line) => line["type"] === "result");
}

/** The control requests the CLI sent the page whose subtype is `subtype`. */
function controlRequests(
  raw: string,
  subtype: string,
): readonly Readonly<Record<string, unknown>>[] {
  return lines(raw).filter((line) => {
    const request = line["request"];

    return (
      line["type"] === "control_request" &&
      typeof request === "object" &&
      request !== null &&
      Reflect.get(request, "subtype") === subtype
    );
  });
}

/** The hook callbacks the CLI asked the page to run for a Notification. */
function notificationCallbacks(raw: string): number {
  return controlRequests(raw, "hook_callback").filter((line) =>
    JSON.stringify(line).includes('"hook_event_name":"Notification"'),
  ).length;
}

/** The tool names the run offered: those its init line lists and those of its last turn's request. */
function offered(view: Readonly<RunView>): readonly string[] {
  const tools = initMessage(view.raw)?.["tools"];

  return [
    ...(Array.isArray(tools) ? tools.filter((tool) => typeof tool === "string") : []),
    ...(view.request?.toolNames ?? []),
  ];
}

/** The text a replayed message carries, which no other line of the run holds. */
const REPLAYED = "probe-replayed-message";

/** Cases that show a flag or variable acting on a run the page hosts as an Agent SDK host: standard input held open for stream-json messages, the page's own MCP server and Notification hook declared in its `initialize` request, and permission requests answered in the page. */
export const SDK_HOST_CASES: readonly EffectCase[] = [
  {
    covers: ["--input-format"],
    // With stream-json input one process answers each message the page writes; without it the CLI reads all of its input as one prompt once the page ends it, and answers once.
    exact: true,
    host: { followUps: ["probe a second message"] },
    flags: "-p --input-format stream-json --output-format stream-json --verbose",
    shows: ({ raw }) =>
      results(raw).length >= 2 ? "one process answered two messages" : undefined,
  },
  {
    covers: ["--replay-user-messages"],
    host: {},
    prompt: REPLAYED,
    flags: "--replay-user-messages",
    shows: ({ raw }) =>
      lines(raw).some(
        (line) => line["type"] === "user" && JSON.stringify(line["message"]).includes(REPLAYED),
      )
        ? "the message the page sent came back on standard output"
        : undefined,
  },
  {
    covers: ["CLAUDE_AGENT_SDK_MCP_NO_PREFIX"],
    host: {},
    env: "CLAUDE_AGENT_SDK_MCP_NO_PREFIX=1",
    shows: (view: Readonly<RunView>): string | undefined => {
      const names = offered(view);

      return names.includes("notify") && !names.includes("mcp__page__notify")
        ? "the page's MCP tool is offered as notify"
        : undefined;
    },
  },
  {
    covers: ["CLAUDE_CODE_EXIT_AFTER_STOP_DELAY"],
    // The input stays open after the answer: with the delay the CLI exits once it has been idle that long, and without it the run waits for more input until the page's time limit.
    host: { holdInput: true },
    env: "CLAUDE_CODE_EXIT_AFTER_STOP_DELAY=3000",
    minutes: 2,
    shows: ({ raw, status }) =>
      status.startsWith("exit ") && results(raw).length > 0
        ? "the CLI exited by itself with its input still open"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_DISABLE_PERMISSION_PROMPT_NOTIFY_HOOKS"],
    // A permission request left waiting runs the page's Notification hook after some seconds; the page answers after ten, so without the variable the hook has run by then, and with it the request waits alone.
    exact: true,
    host: { answerAfterMs: 10_000 },
    flags: HOSTED_EXACT,
    env: "CLAUDE_CODE_DISABLE_PERMISSION_PROMPT_NOTIFY_HOOKS=1",
    plan: WRITE,
    shows: ({ raw }) =>
      controlRequests(raw, "can_use_tool").length > 0 &&
      results(raw).length > 0 &&
      notificationCallbacks(raw) === 0
        ? "a permission request waited ten seconds with no Notification hook run"
        : undefined,
  },
  {
    covers: ["--permission-prompts"],
    // With permission requests routed nowhere the Write is refused without the page being asked; without the flag the page is asked and allows it.
    exact: true,
    host: {},
    flags: `${HOSTED_EXACT} --permission-prompts none`,
    plan: WRITE,
    shows: ({ raw, toolResults }) =>
      controlRequests(raw, "can_use_tool").length === 0 && toolResults[0]?.isError === true
        ? "the Write was refused without asking the page"
        : undefined,
  },
];

/** Cases on a run the page hosts that wait on a timing of the CLI longer than the usual time limit allows. */
export const SDK_HOST_LONG_CASES: readonly EffectCase[] = [
  {
    covers: ["CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS"],
    // A remote session that sleeps compacts after a minute idle once its conversation is full enough, its prompt cache warm. The replies report 20000 input tokens and a cache read: below the CLI's own threshold, so without the variable the session stays as it is, and above the variable's 10000, so with it the session compacts.
    host: { holdInput: true },
    env: [
      "CLAUDE_CODE_REMOTE=true",
      "CLAUDE_CODE_SLEEP_COMPACT=1",
      "CLAUDE_CODE_SLEEP_COMPACT_AFTER_MS=60000",
      "CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS=10000",
    ].join("\n"),
    inputTokens: 20_000,
    cacheReadTokens: 50_000,
    minutes: 4,
    shows: ({ raw }) =>
      raw.includes('"status":"compacting"') || raw.includes('"subtype":"compact_boundary"')
        ? "the idle session compacted"
        : undefined,
  },
];
