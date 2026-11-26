import { header, type EffectCase, type RunView } from "./types.ts";

/** The stream-json output flags of a print run in exact mode, which the page passes in its default mode. */
const STREAM = "-p --output-format stream-json --verbose";

/** The path under which Claude Code downloads its feature flags from the Anthropic API. */
const FEATURE_FLAGS = "/api/eval/";

/** Whether the run asked the Anthropic API for its feature flags. */
function askedForFlags(view: Readonly<RunView>): boolean {
  return view.requests.some((request) => request.url.startsWith(FEATURE_FLAGS));
}

/**
 * Cases that show a name taking effect once the run addresses the Anthropic API itself (a key in place of the gateway, with no base URL, relayed by the page server to the mock), with the page's switch for nonessential traffic out of the way (exact mode): names Claude Code acts on only on that route.
 */
export const FIRST_PARTY_CASES: readonly EffectCase[] = [
  {
    covers: ["CLAUDE_CODE_DISABLE_FEATURE_FLAGS"],
    firstParty: true,
    exact: true,
    flags: STREAM,
    env: "CLAUDE_CODE_DISABLE_FEATURE_FLAGS=1",
    shows: (view) =>
      view.request !== undefined && !askedForFlags(view) ? "no feature-flag download" : undefined,
  },
  {
    covers: ["DISABLE_GROWTHBOOK"],
    firstParty: true,
    exact: true,
    flags: STREAM,
    env: "DISABLE_GROWTHBOOK=1",
    shows: (view) =>
      view.request !== undefined && !askedForFlags(view) ? "no feature-flag download" : undefined,
  },
  {
    covers: ["CLAUDE_CODE_GZIP_REQUEST_BODIES"],
    firstParty: true,
    exact: true,
    flags: STREAM,
    env: "CLAUDE_CODE_GZIP_REQUEST_BODIES=0",
    // Claude Code gzips every request to the Anthropic API above a few kilobytes unless this is off.
    shows: ({ request }) =>
      request !== undefined && header(request, "content-encoding") === ""
        ? "the request body sent uncompressed"
        : undefined,
  },
];
