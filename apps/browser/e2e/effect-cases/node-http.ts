import type { Step, StepContext } from "claude-runtime/testing/mock-server.ts";
import { DOWNLOAD_HOST, type EffectCase, type RunView } from "./types.ts";

/** The stream-json output flags of a print run in exact mode, with WebFetch allowed. */
const FETCHING = "-p --output-format stream-json --verbose --allowedTools WebFetch";

/** The path of the download that the mock holds unanswered. */
const HELD = "/held";

/** The path of the download that sends headers and an initial chunk, then goes silent. */
const STALLED = "/stalled";

/** A plan whose one tool call has WebFetch download `path` from the download host, which the page server relays to the mock. */
function fetchOnce(path: string): (context: Readonly<StepContext>) => Step | undefined {
  return (context) =>
    context.results.length === 0
      ? {
          tool: "WebFetch",
          input: { url: `https://${DOWNLOAD_HOST}${path}`, prompt: "summarise the page" },
        }
      : undefined;
}

/** The text of the first tool result, or an empty string. */
function firstResult(view: Readonly<RunView>): string {
  return view.toolResults[0]?.text ?? "";
}

/**
 * Cases for names Claude Code acts on through its own HTTP client, which sends through Node's `https`: the shims send it as a fetch, and the page server's relay carries it to the host it names (Anthropic's, or one its configuration lists), here the mock. Each runs on the first-party route, so Claude Code addresses the Anthropic API itself and asks it whether a domain may be fetched.
 */
export const NODE_HTTP_CASES: readonly EffectCase[] = [
  {
    covers: ["CLAUDE_CODE_WEBFETCH_DEADLINE_MS"],
    firstParty: true,
    exact: true,
    flags: FETCHING,
    env: "CLAUDE_CODE_WEBFETCH_DEADLINE_MS=3000",
    holdPaths: [HELD],
    plan: fetchOnce(HELD),
    // Without the variable the held download ends only by the HTTP client's own minute-long timeout, which says nothing of a deadline.
    shows: (view) =>
      firstResult(view).includes("within the 3s deadline")
        ? "the held download ended at the 3 s deadline"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_WEBFETCH_SILENCE_MS"],
    since: "2.1.333",
    firstParty: true,
    exact: true,
    flags: FETCHING,
    env: "CLAUDE_CODE_WEBFETCH_SILENCE_MS=3000",
    stallPaths: [STALLED],
    plan: fetchOnce(STALLED),
    // Without the variable a silent stream waits out the default silence limit instead of failing after 3 s with no data.
    shows: (view) =>
      firstResult(view).includes("No data for 3s")
        ? "the stalled download ended after 3 s of silence"
        : undefined,
  },
  {
    covers: ["ANTHROPIC_SMALL_FAST_MODEL"],
    firstParty: true,
    exact: true,
    flags: FETCHING,
    env: "ANTHROPIC_SMALL_FAST_MODEL=probe-small-model",
    plan: fetchOnce("/page"),
    // WebFetch has the small model summarise what it downloaded, in a request that offers no tools.
    shows: ({ requests }) =>
      requests.some(
        (request) => request.toolCount === 0 && request.body.model === "probe-small-model",
      )
        ? "WebFetch's summary asked the small model"
        : undefined,
  },
];
