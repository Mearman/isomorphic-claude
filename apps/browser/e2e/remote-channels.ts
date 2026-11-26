/**
 * Whether a channel's message reaches the conversation: one run of the CLI through the remote provider with a plugin on the agent's machine whose stdio MCP server is a channel and pushes a message while the model's tool call is in flight.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { buildScenario } from "claude-runtime/host/scenario.ts";
import { startMockMessages } from "claude-runtime/testing/mock-server.ts";
import { DIST, TOKEN, runCli, startAgent } from "./remote-agent.ts";

const PLUGIN = "e2echannel";
/** The marketplace the CLI gives a plugin loaded with `--plugin-dir`. */
const MARKETPLACE = "inline";
const TOOL = `mcp__plugin_${PLUGIN}_chan__echo`;
/** The text the channel pushes, which no other part of the run writes. */
const CHANNEL_MESSAGE = "message-pushed-through-the-channel";
const MCP_SERVER = path.join(import.meta.dirname, "mcp-echo-server.ts");
const TIMEOUT_MS = 240_000;
const MS_PER_MINUTE = 60_000;

/** What one run showed. */
export interface ChannelRun {
  readonly exit: number | null;
  /** The result of the model's call to the channel server's tool, which shows the server was connected and called, whether or not the CLI listened to it as a channel. */
  readonly toolResult: string;
  /** Whether any request to the model carried the pushed text. */
  readonly heard: boolean;
  readonly detail: string;
}

/**
 * Runs the CLI once, with `--channels` naming the plugin or without it. The machine's `~/.claude.json` holds the two feature flags Anthropic's service serves to an account that has channels: the switch itself and the list of approved channel plugins. Both runs hold them, so the flag is the only difference.
 */
export async function runChannel(listen: boolean): Promise<ChannelRun> {
  const parent = realpathSync(mkdtempSync(path.join(tmpdir(), "remote-channel-")));
  const root = path.join(parent, "sandbox");
  const work = path.join(root, "work");
  const home = path.join(root, "home");
  const plugin = path.join(root, "plugin");
  mkdirSync(work, { recursive: true });
  mkdirSync(home);
  mkdirSync(path.join(root, ".tmp"));
  mkdirSync(path.join(plugin, ".claude-plugin"), { recursive: true });
  writeFileSync(
    path.join(plugin, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: PLUGIN, version: "1.0.0" }),
  );
  writeFileSync(
    path.join(plugin, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        chan: {
          command: process.execPath,
          args: [MCP_SERVER],
          env: { E2E_CHANNEL_MESSAGE: CHANNEL_MESSAGE },
        },
      },
    }),
  );
  writeFileSync(
    path.join(home, ".claude.json"),
    JSON.stringify({
      cachedGrowthBookFeatures: {
        tengu_harbor: true,
        tengu_harbor_ledger: [{ marketplace: MARKETPLACE, plugin: PLUGIN }],
      },
    }),
  );
  const mock = await startMockMessages({
    script: "tools",
    workDir: work,
    plan: ({ results, deferredToolNames }) =>
      [
        {
          tool: "ToolSearch",
          input: { query: `select:${deferredToolNames.join(",")}`, max_results: 20 },
        },
        { tool: TOOL, input: { text: "ping" } },
      ][results.length],
  });
  const agent = await startAgent(root);
  try {
    const scenario = buildScenario({
      prompt: "call the channel",
      options: {
        auth: { kind: "gateway", port: mock.port },
        model: "mock",
        effort: "medium",
        minutes: TIMEOUT_MS / MS_PER_MINUTE,
        flags: [
          "--plugin-dir",
          plugin,
          ...(listen ? ["--channels", `plugin:${PLUGIN}@${MARKETPLACE}`] : []),
        ],
        env: {},
      },
      files: {},
      sessionId: null,
      origin: `http://127.0.0.1:${String(mock.port)}`,
    });
    const allowed = scenario.args.indexOf("--allowedTools") + 1;
    const done = await runCli({
      bundleUrl: pathToFileURL(path.join(DIST, "cli.browser.mjs")).href,
      assetsPath: path.join(DIST, "assets.json"),
      url: `ws://127.0.0.1:${String(agent.port)}`,
      token: TOKEN,
      args: scenario.args.map((arg, at) => (at === allowed ? `${arg} ${TOOL}` : arg)),
      env: {
        ...scenario.env,
        // The page turns the CLI's own traffic off, which also stops it reading the cached flags unless this is set.
        CLAUDE_CODE_GB_DISK_CACHE_WHEN_TELEMETRY_OFF: "1",
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${String(mock.port)}`,
        HOME: home,
        TMPDIR: path.join(root, ".tmp"),
        CLAUDE_CODE_TMPDIR: path.join(root, ".tmp"),
      },
      cwd: work,
      timeoutMs: TIMEOUT_MS,
      recordCalls: false,
    });
    const toolResult = mock.toolResults().at(-1)?.text ?? "<no result>";
    const heard = mock.requests.some((request) => request.messageText.includes(CHANNEL_MESSAGE));

    return {
      exit: done.exit,
      toolResult,
      heard,
      detail: `exit ${String(done.exit)}, tool result ${JSON.stringify(toolResult.slice(0, 120))}, channel message ${heard ? "in" : "not in"} the ${String(mock.requests.length)} requests; stderr ${JSON.stringify(done.out.stderr.slice(-400))}`,
    };
  } finally {
    await agent.stop();
    await mock.close();
    rmSync(parent, { recursive: true, force: true });
  }
}
