import type { Step, StepContext } from "claude-runtime/testing/mock-server.ts";
import type { EffectCase, RunView } from "./types.ts";

/** The web search cap every case here starts from: one search per turn, so a second search is refused unless the budget refills. */
const ONE_SEARCH = "CLAUDE_CODE_MAX_WEB_SEARCHES_PER_SESSION=1";

/** A refill rate high enough that the budget is whole again between two scripted searches. */
const FAST_REFILL = "CLAUDE_CODE_WEB_SEARCH_REFILLS_PER_HOUR=3600000";

/** How many results the search plan waits for: the ToolSearch that loads WebSearch, then two searches. */
const SEARCH_RESULTS = 3;

/** How many remote MCP servers the batch-size case starts, and how long the first request to the later ones must trail the first request to the earlier one when they connect one at a time. */
const SERVERS = ["h1", "h2", "h3"] as const;
const SERIAL_GAP_MS = 1000;

/** How long each held connection attempt lasts, and how many of the first requests are held: every attempt of every server (the client tries each twice), so the model request that follows is not. */
const HOLD_MS = 3000;
const CONNECT_ATTEMPTS = SERVERS.length * 2;

/** The flag that declares the remote MCP servers, each an HTTP endpoint on the mock (which answers nothing an MCP client accepts, so the servers fail, but each connection attempt is a timestamped request). */
const MCP_FLAG = `--mcp-config '${JSON.stringify({
  mcpServers: Object.fromEntries(
    SERVERS.map((name) => [name, { type: "http", url: `{mock}/v1/messages/${name}` }]),
  ),
})}'`;

/** A plan that loads WebSearch and calls it twice. */
function twoSearches({ toolNames, results }: Readonly<StepContext>): Step | undefined {
  if (!toolNames.includes("WebSearch")) {
    return results.length === 0
      ? { tool: "ToolSearch", input: { query: "select:WebSearch" } }
      : undefined;
  }

  return results.length < SEARCH_RESULTS
    ? { tool: "WebSearch", input: { query: `probe ${String(results.length)}` } }
    : undefined;
}

/** When the mock first received a request on the path of the named MCP server, or undefined when it received none. */
function firstConnect(view: Readonly<RunView>, name: string): number | undefined {
  return view.requests.find((request) => request.url === `/v1/messages/${name}`)?.receivedAt;
}

/** Cases whose effect shows in tool results or in the timing of the CLI's connections. */
export const BATCH_5_CASES: readonly EffectCase[] = [
  {
    covers: ["CLAUDE_CODE_WEB_SEARCH_REFILLS_PER_HOUR"],
    flags: "--allowedTools WebSearch",
    env: `${ONE_SEARCH}\n${FAST_REFILL}`,
    plan: twoSearches,
    shows: ({ toolResults }: Readonly<RunView>): string | undefined => {
      const searches = toolResults.filter((result) =>
        result.text.startsWith("Web search results for query"),
      );

      return searches.length === 2 &&
        !searches.some((result) => result.text.includes("web search budget is used up"))
        ? "the second search ran because the budget refilled"
        : undefined;
    },
  },
  {
    covers: ["MCP_REMOTE_SERVER_CONNECTION_BATCH_SIZE"],
    flags: MCP_FLAG,
    env: "MCP_CONNECTION_NONBLOCKING=0\nMCP_REMOTE_SERVER_CONNECTION_BATCH_SIZE=1",
    // Each connection attempt is held for longer than the gap, so a batch of one cannot start the next server until the held one gives up, while a larger batch starts them all at once.
    fault: (attempt) => (attempt <= CONNECT_ATTEMPTS ? { stallMs: HOLD_MS } : undefined),
    shows: (view: Readonly<RunView>): string | undefined => {
      const [first, second, third] = SERVERS.map((name) => firstConnect(view, name));

      return first !== undefined &&
        second !== undefined &&
        third !== undefined &&
        second - first >= SERIAL_GAP_MS &&
        third - second >= SERIAL_GAP_MS
        ? "the servers were connected one at a time"
        : undefined;
    },
  },
];
