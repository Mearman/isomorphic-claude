import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { manifestSchema } from "claude-runtime/docs-coverage/coverage.ts";
import { buildScenario, defaultOptions, validateOptions } from "claude-runtime/host/scenario.ts";
import { run, vfsDirectory } from "node-shims/shims/child_process/test-support.ts";
import { http, https, net, tls } from "node-shims/shims/netstubs.ts";
import { earlyProcess } from "node-shims/shims/process-early.ts";
import { openSession } from "provider-idb/session.ts";

/** This file's path in the repository, which a manifest entry names as its test. */
const THIS_FILE = "apps/browser/src/testing/runner-limits.unit.test.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");
const manifest = manifestSchema.parse(
  JSON.parse(
    readFileSync(path.join(REPO_ROOT, "packages/claude-runtime/env-vars-coverage.json"), "utf8"),
  ),
);

/**
 * A fact about how the runner is built on which the recorded reason of some unsupported names rests, with a check that fails when the fact stops being true: the names must then be examined again.
 */
interface DesignLimit {
  /** The fact, as the test's title. */
  readonly fact: string;
  /** The manifest names whose reason rests on it. */
  readonly names: readonly string[];
  /** Asserts the fact. */
  readonly check: () => void | Promise<void>;
}

/** The scenario the page builds for a message with these extra flags, printed or, with `terminal`, interactive in the page's terminal. */
function scenarioWith(
  flags: string,
  { prompt = "hi", terminal = false }: Readonly<{ prompt?: string; terminal?: boolean }> = {},
): ReturnType<typeof buildScenario> {
  const checked = validateOptions({ ...defaultOptions, flags });
  if (!checked.ok) throw new Error(checked.message);

  return buildScenario({
    prompt,
    options: checked.value,
    files: {},
    sessionId: null,
    origin: "http://127.0.0.1:5173",
    ...(terminal ? { terminal: { cols: 80, rows: 24 } } : {}),
  });
}

/** The error a connection attempt reports, or undefined when it connects. */
async function connectionError(target: string | number): Promise<{ code?: string } | undefined> {
  return new Promise((resolve) => {
    const socket = typeof target === "string" ? net.connect(target) : net.connect(target);
    socket.once("connect", () => {
      resolve(undefined);
    });
    socket.once("error", (error: Readonly<{ code?: string }>) => {
      resolve(error);
    });
  });
}

/** Every source file of the Node shims, tests left out. */
function shimSources(directory: string): readonly string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) return shimSources(file);

    return entry.name.endsWith(".ts") && !entry.name.includes(".test.") ? [file] : [];
  });
}

/** The recorded limits that rest on how the runner is built. */
const DESIGN_LIMITS: readonly DesignLimit[] = [
  {
    // A subcommand such as `claude mcp` refuses the options the page passes ("error: unknown option '--model'"), so even a terminal prompt that names one starts no subcommand.
    fact: "a printed run starts with -p and the prompt, and a terminal run with the prompt and then the page's own options",
    names: ["CLAUDE_CODE_CONFIG_LOCK_WAIT_MS", "--client-secret"],
    check: () => {
      expect(scenarioWith("").args.slice(0, 2)).toEqual(["-p", "hi"]);
      expect(scenarioWith("", { prompt: "mcp", terminal: true }).args.slice(0, 2)).toEqual([
        "mcp",
        "--model",
      ]);
      expect(validateOptions({ ...defaultOptions, flags: "-p" }).ok).toBe(false);
      expect(validateOptions({ ...defaultOptions, flags: "--print" }).ok).toBe(false);
    },
  },
  {
    // With no stream-json input a printed run's input closes after its one prompt, so there is no message to replay and no session left idle with its input open, where the idle compaction that acts within a run's time would run.
    fact: "the page refuses --input-format, so no stream-json user message reaches the CLI's standard input",
    names: ["--replay-user-messages", "CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS"],
    check: () => {
      expect(validateOptions({ ...defaultOptions, flags: "--input-format stream-json" }).ok).toBe(
        false,
      );
    },
  },
  {
    fact: "the shims have no TLS: a TLS connection, a TLS server and an https request all throw",
    names: [
      "CLAUDE_CODE_CERT_STORE",
      "CLAUDE_CODE_CLIENT_CERT",
      "CLAUDE_CODE_CLIENT_KEY",
      "CLAUDE_CODE_CLIENT_KEY_PASSPHRASE",
      "CLAUDE_CODE_DISABLE_MTLS_RELOAD_ON_STALE_CONNECTION",
    ],
    check: () => {
      expect(() => tls.connect()).toThrow("not available in the browser shim");
      expect(() => tls.createServer()).toThrow("not available in the browser shim");
      expect(() => https.request()).toThrow("not available in the browser shim");
    },
  },
  {
    fact: "the shims make no request through Node's http or https, so no HTTP agent carries a request",
    // Claude Code's own HTTP client sends through Node's https alone: WebFetch's domain check fails before any download a deadline could time, and no error report is posted.
    names: [
      "API_FORCE_IDLE_TIMEOUT",
      "CLAUDE_CODE_PROXY_RESOLVES_HOSTS",
      "CLAUDE_CODE_WEBFETCH_DEADLINE_MS",
      "DISABLE_ERROR_REPORTING",
    ],
    check: () => {
      expect(() => http.request()).toThrow("use fetch");
      expect(() => http.get()).toThrow("use fetch");
      expect(() => https.get()).toThrow("use fetch");
    },
  },
  {
    fact: "a local server never accepts a connection and a local socket never connects, so nothing outside the run can reach it or be reached",
    names: [
      "--callback-port",
      "--chrome",
      "--ide",
      "CLAUDE_CODE_AUTO_CONNECT_IDE",
      "CLAUDE_CODE_ENABLE_CFC",
      "CLAUDE_CODE_IDE_HOST_OVERRIDE",
      "CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL",
      "CLAUDE_CODE_IDE_SKIP_VALID_CHECK",
      "CLAUDE_CODE_MESSAGING_SOCKET",
      "CLAUDE_CODE_MESSAGING_TOKEN",
      "MCP_OAUTH_CALLBACK_PORT",
      "--bg",
      "--exec",
    ],
    check: async () => {
      const accepted: unknown[] = [];
      const port = 45_678;
      const server = net.createServer();
      server.on("connection", (socket: unknown) => accepted.push(socket));
      await new Promise<void>((resolve) => {
        server.listen(port, resolve);
      });

      expect(await connectionError(port)).toMatchObject({ code: "ECONNREFUSED" });
      expect(await connectionError("/tmp/claude-probe.sock")).toMatchObject({ code: "ENOENT" });
      expect(accepted).toEqual([]);
    },
  },
  {
    fact: "the machine the in-browser run sees is Linux, never Windows",
    names: [
      "CLAUDE_CODE_DISABLE_WINDOWS_SHELL_LAUNCHER",
      "CLAUDE_CODE_GIT_BASH_PATH",
      "CLAUDE_CODE_POWERSHELL_RESPECT_EXECUTION_POLICY",
    ],
    check: async () => {
      const provider = await openSession("platform-probe", {
        environment: { indexedDB: new IDBFactory(), keyRange: IDBKeyRange },
      });
      try {
        expect((await provider.process.info({})).platform).toBe("linux");
      } finally {
        provider.disconnect();
      }
      expect(earlyProcess.platform).toBe("linux");
    },
  },
  {
    fact: "no shim emits the process memoryPressure event, the only trigger of the background-shell reap",
    names: ["CLAUDE_CODE_DISABLE_BG_SHELL_PRESSURE_REAP"],
    check: () => {
      const emitting = shimSources(path.join(REPO_ROOT, "packages/node-shims/src")).filter((file) =>
        readFileSync(file, "utf8").includes("memoryPressure"),
      );

      expect(emitting).toEqual([]);
    },
  },
  {
    fact: "the shell's git is a stub that answers every repository command as outside a repository, so no clone, pull or worktree can be made",
    names: [
      "CLAUDE_CODE_ENABLE_BACKGROUND_PLUGIN_REFRESH",
      "CLAUDE_CODE_PLUGIN_GIT_TIMEOUT_MS",
      "CLAUDE_CODE_PLUGIN_KEEP_MARKETPLACE_ON_FAILURE",
      "CLAUDE_CODE_PLUGIN_PREFER_HTTPS",
      "CLAUDE_CODE_SYNC_PLUGIN_INSTALL",
      "CLAUDE_CODE_SYNC_PLUGIN_INSTALL_TIMEOUT_MS",
      "FORCE_AUTOUPDATE_PLUGINS",
    ],
    check: () => {
      const base = vfsDirectory();
      const commands = [
        ["init"],
        ["clone", "https://example.com/marketplace.git", "m"],
        ["pull"],
        ["worktree", "add", "wt"],
        ["rev-parse", "--show-toplevel"],
      ];

      expect(commands.map((args) => run("git", args, base).status)).toEqual(
        commands.map(() => 128),
      );
      expect(run("git", ["status"], base).stderr).toContain("not a git repository");
    },
  },
];

describe("recorded limits that rest on how the runner is built", () => {
  it.each(DESIGN_LIMITS.map((limit) => [limit.fact, limit] as const))("%s", async (_, limit) => {
    await limit.check();
  });

  it("checks here exactly the unsupported names whose entry names this file as its test", () => {
    const listed = DESIGN_LIMITS.flatMap((limit) => limit.names).sort();
    const pointing = [...Object.entries(manifest.envVars), ...Object.entries(manifest.flags)]
      .filter(([, entry]) => entry.status === "unsupported" && entry.test === THIS_FILE)
      .map(([name]) => name)
      .sort();

    expect(listed).toEqual(pointing);
  });
});
