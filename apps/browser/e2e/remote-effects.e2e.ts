import type { Outcome } from "./driver.ts";
import { runRemote } from "./remote.e2e.ts";
import { REMOTE_EFFECT_COVERS } from "./remote-effect-covers.ts";

/** What a stdio MCP server the CLI starts reports about the `E2E_PROBE` variable the CLI's own environment holds. */
const PROBE_HELD = "probe=held";
const PROBE_UNSET = "probe=unset";

const MCP_ASSERTION = `[effect:${REMOTE_EFFECT_COVERS.join(",")}] with the variable set the CLI starts a stdio MCP server without the environment it holds, and without it the server receives that environment`;

/** One run of the remote flow, with the extra environment given, and the text the stdio MCP server returned. */
async function mcpResult(env: Readonly<Record<string, string>>): Promise<string> {
  let text = "<no result>";
  await runRemote({
    env,
    onMcpResult: (value) => {
      text = value;
    },
  });

  return text;
}

export const ASSERTIONS: readonly string[] = [MCP_ASSERTION];

/** Runs the remote flow once without and once with `CLAUDE_CODE_MCP_ALLOWLIST_ENV` and compares what the stdio MCP server received. */
export async function runRemoteEffects(): Promise<Outcome[]> {
  const without = await mcpResult({});
  const withVariable = await mcpResult({ CLAUDE_CODE_MCP_ALLOWLIST_ENV: "1" });

  return [
    {
      name: MCP_ASSERTION,
      ok: without.includes(PROBE_HELD) && withVariable.includes(PROBE_UNSET),
      detail: `without: ${JSON.stringify(without)}; with: ${JSON.stringify(withVariable)}`,
    },
  ];
}
