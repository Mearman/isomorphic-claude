import type { Outcome } from "./driver.ts";
import { runRemote } from "./remote.e2e.ts";
import { runSharedRefresh } from "./remote-auth-lock.ts";
import { runChannel } from "./remote-channels.ts";
import { REMOTE_EFFECT_COVERS } from "./remote-effect-covers.ts";

/** What a stdio MCP server the CLI starts reports about the `E2E_PROBE` variable the CLI's own environment holds. */
const PROBE_HELD = "probe=held";
const PROBE_UNSET = "probe=unset";

/** More servers than the CLI's default batch of three, each slow to answer `initialize`, so the number spawned before the first answers is the batch size the CLI used. */
const SERVERS = 4;
const INIT_DELAY_MS = 1500;
const DEFAULT_BATCH = 3;
const SINGLE_BATCH = 1;

const ALLOWLIST_ASSERTION = `[effect:${REMOTE_EFFECT_COVERS.allowlist}] with the variable set the CLI starts a stdio MCP server without the environment it holds, and without it the server receives that environment`;
const BATCH_ASSERTION = `[effect:${REMOTE_EFFECT_COVERS.batchSize}] with the variable set to 1 the CLI spawns one stdio MCP server before the first answers, and without it the default batch of three`;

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

/** One run with several slow stdio MCP servers, and how many of them the CLI spawned before the first one answered `initialize`. */
async function spawnedBeforeFirstReady(env: Readonly<Record<string, string>>): Promise<number> {
  let events: readonly string[] = [];
  await runRemote({
    env,
    mcpServers: SERVERS,
    mcpInitDelayMs: INIT_DELAY_MS,
    onMcpTrace: (trace) => {
      events = trace;
    },
  });
  const firstReady = events.indexOf("ready");

  return (firstReady === -1 ? events : events.slice(0, firstReady)).filter(
    (event) => event === "start",
  ).length;
}

const AUTH_LOCK_ASSERTION = `[effect:${REMOTE_EFFECT_COVERS.authRefreshLock}] with the variable set two CLI processes asking for a sign-in refresh at once each run the refresh command, and without it the two share one run`;
const CHANNELS_ASSERTION = `[effect:${REMOTE_EFFECT_COVERS.channels}] with the flag naming a plugin a message its channel server pushes reaches the model, and without it the same server's message does not`;
/** How often the refresh command runs for two processes that ask at once: once when they share it, once each when they do not. */
const SHARED_RUNS = 1;
const UNSHARED_RUNS = 2;

export const ASSERTIONS: readonly string[] = [
  ALLOWLIST_ASSERTION,
  BATCH_ASSERTION,
  AUTH_LOCK_ASSERTION,
  CHANNELS_ASSERTION,
];

/** Runs the CLI through the remote provider without and with each setting and compares what the machine and the model saw. */
export async function runRemoteEffects(): Promise<Outcome[]> {
  const without = await mcpResult({});
  const withVariable = await mcpResult({ CLAUDE_CODE_MCP_ALLOWLIST_ENV: "1" });
  const defaultBatch = await spawnedBeforeFirstReady({});
  const singleBatch = await spawnedBeforeFirstReady({ MCP_SERVER_CONNECTION_BATCH_SIZE: "1" });

  const shared = await runSharedRefresh({});
  const unshared = await runSharedRefresh({ CLAUDE_CODE_DISABLE_AUTH_REFRESH_LOCK: "1" });
  const deaf = await runChannel(false);
  const listening = await runChannel(true);
  const called = (run: typeof deaf): boolean => run.exit === 0 && run.toolResult.includes("pong:");

  return [
    {
      name: ALLOWLIST_ASSERTION,
      ok: without.includes(PROBE_HELD) && withVariable.includes(PROBE_UNSET),
      detail: `without: ${JSON.stringify(without)}; with: ${JSON.stringify(withVariable)}`,
    },
    {
      name: BATCH_ASSERTION,
      ok: defaultBatch === DEFAULT_BATCH && singleBatch === SINGLE_BATCH,
      detail: `spawned before the first answered: ${String(defaultBatch)} without, ${String(singleBatch)} with the variable at 1`,
    },
    {
      name: AUTH_LOCK_ASSERTION,
      ok:
        shared.bothFinished &&
        unshared.bothFinished &&
        shared.commandRuns === SHARED_RUNS &&
        unshared.commandRuns === UNSHARED_RUNS,
      detail: `without: ${shared.detail}; with: ${unshared.detail}`,
    },
    {
      name: CHANNELS_ASSERTION,
      ok: called(deaf) && called(listening) && !deaf.heard && listening.heard,
      detail: `without: ${deaf.detail}; with: ${listening.detail}`,
    },
  ];
}
