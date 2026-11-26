import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { manifestSchema } from "claude-runtime/docs-coverage/coverage.ts";
import { buildScenario, defaultOptions, validateOptions } from "claude-runtime/host/scenario.ts";
import { CLI_EXECUTABLE } from "claude-runtime/host/protocol.ts";
import { spawnSync } from "node-shims/shims/child_process.ts";
import { run, vfsDirectory } from "node-shims/shims/child_process/test-support.ts";
import fs from "node-shims/shims/fs.ts";
import { createServer as createRealServer } from "node:net";
import type { ClientRequest } from "node-shims/shims/http-client.ts";
import { https, net, tls } from "node-shims/shims/netstubs.ts";
import { earlyProcess } from "node-shims/shims/process-early.ts";
import { openSession } from "provider-idb/session.ts";
import { initialState, reduce } from "../page/state.ts";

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

/** The options the shims' Node http client hands its fetch for the request `start` makes, which is written to and ended. */
async function fetchInitOf(start: () => ClientRequest): Promise<RequestInit> {
  const previous = globalThis.__NODE_HTTP_FETCH;
  const sent = new Promise<RequestInit>((resolve) => {
    globalThis.__NODE_HTTP_FETCH = async (_input, init) => {
      resolve(init ?? {});

      return Promise.resolve(new Response(""));
    };
  });
  start().end("{}");

  return sent.finally(() => {
    globalThis.__NODE_HTTP_FETCH = previous;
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
    // Exact mode starts `claude mcp add` and `remove`, which take the configuration lock only while they write; a second process would have to hold it at that instant.
    fact: "a tab runs one process at a time: a message sent while a run is in flight starts nothing",
    names: ["CLAUDE_CODE_CONFIG_LOCK_WAIT_MS"],
    check: () => {
      const ready = { ...initialState(), chosen: { bundle: "blob:probe", assets: {} } };
      const started = reduce(ready, { type: "send", origin: "http://127.0.0.1:5173" });
      expect(started.run).not.toBeNull();
      const again = reduce(
        { ...started, draft: "a second message" },
        { type: "send", origin: "http://127.0.0.1:5173" },
      );

      expect(again.run?.id).toBe(started.run?.id);
      expect(again.runs).toBe(started.runs);
    },
  },
  {
    fact: "the shims have no TLS: a TLS connection and a TLS server throw, and an https request is a fetch given no certificate, key or CA set",
    // R2 (a network capability in the provider contract) is what would give a request a TLS context of the run's own.
    names: [
      "CLAUDE_CODE_CERT_STORE",
      "CLAUDE_CODE_CLIENT_CERT",
      "CLAUDE_CODE_CLIENT_KEY",
      "CLAUDE_CODE_CLIENT_KEY_PASSPHRASE",
      "CLAUDE_CODE_DISABLE_MTLS_RELOAD_ON_STALE_CONNECTION",
    ],
    check: async () => {
      expect(() => tls.connect()).toThrow("not available in the browser shim");
      expect(() => tls.createServer()).toThrow("not available in the browser shim");
      const sent = await fetchInitOf(() =>
        https.request({
          hostname: "api.anthropic.com",
          path: "/v1/messages",
          method: "POST",
          ca: ["probe-ca"],
          cert: "probe-cert",
          key: "probe-key",
          passphrase: "probe-passphrase",
        }),
      );
      expect(Object.keys(sent).sort()).toEqual(["body", "headers", "method", "redirect", "signal"]);
    },
  },
  {
    fact: "a request through Node's http or https is one fetch: the agent it is given is never asked for a connection, so no agent's idle timeout or proxy resolution acts on it",
    // R2 (a network capability in the provider contract, with the CLI's agent on a real socket) is what would let an agent carry the request.
    names: ["API_FORCE_IDLE_TIMEOUT", "CLAUDE_CODE_PROXY_RESOLVES_HOSTS"],
    check: async () => {
      const asked: string[] = [];
      const agent = new https.Agent();
      for (const method of ["addRequest", "createConnection", "getName"]) {
        Reflect.set(agent, method, () => {
          asked.push(method);
        });
      }
      const sent = await fetchInitOf(() =>
        https.request({ hostname: "api.anthropic.com", path: "/", method: "POST", agent }),
      );
      expect(sent.method).toBe("POST");
      expect(asked).toEqual([]);
    },
  },
  {
    fact: "a socket path the CLI listens on is reached only from inside its own process: the page server's bridge carries ports, and a listener on a path is offered to no host",
    // Claude in Chrome's native-messaging host and another session's message to the CLI's inbox are programs outside the process that connect to a path the CLI listens on.
    names: [
      "--chrome",
      "CLAUDE_CODE_ENABLE_CFC",
      "CLAUDE_CODE_MESSAGING_SOCKET",
      "CLAUDE_CODE_MESSAGING_TOKEN",
    ],
    check: async () => {
      const offered: number[] = [];
      globalThis.__LOOPBACK_EXPOSE = (port) => {
        offered.push(port);

        return () => undefined;
      };
      try {
        const onPath = net.createServer();
        const onPort = net.createServer();
        await new Promise<void>((resolve) => {
          onPath.listen("/tmp/claude-probe-inbox.sock", resolve);
        });
        await new Promise<void>((resolve) => {
          onPort.listen(45_679, resolve);
        });
        onPath.close();
        onPort.close();

        expect(offered).toEqual([45_679]);
      } finally {
        globalThis.__LOOPBACK_EXPOSE = undefined;
      }
    },
  },
  {
    fact: "a connection the CLI makes reaches only a listener inside its own process: a server on this machine's real loopback, such as an IDE extension's, refuses it",
    names: [
      "--ide",
      "CLAUDE_CODE_AUTO_CONNECT_IDE",
      "CLAUDE_CODE_IDE_HOST_OVERRIDE",
      "CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL",
      "CLAUDE_CODE_IDE_SKIP_VALID_CHECK",
    ],
    check: async () => {
      const real = createRealServer();
      await new Promise<void>((resolve) => {
        real.listen(0, "127.0.0.1", resolve);
      });
      const address = real.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      try {
        expect(await connectionError(port)).toMatchObject({ code: "ECONNREFUSED" });
      } finally {
        real.close();
      }
    },
  },
  {
    fact: "the CLI's own executable runs only the ripgrep it embeds: started as Claude Code, it starts no second Claude Code process",
    // --bg hands the session to a supervisor Claude Code starts by running its own executable, and --exec runs a job under it; the file there runs the embedded ripgrep when started as rg and is not an executable otherwise (exit 126), so no supervisor starts.
    names: ["--bg", "--exec"],
    check: () => {
      // The page seeds the executable as it seeds the shim programs, with the marker that runs a built-in program.
      const { files } = scenarioWith("");
      const marker = files["/usr/bin/rg"];
      if (marker === undefined) throw new Error("the page seeds no ripgrep");
      expect(files[CLI_EXECUTABLE]).toBe(marker);
      fs.seed({ [CLI_EXECUTABLE]: marker });
      const base = vfsDirectory({ "f.txt": "needle\n" });
      // The runner presents the executable as the process's own; this test runs in Node's process.
      const nodeExecutable = process.execPath;
      process.execPath = CLI_EXECUTABLE;
      try {
        const asRipgrep = spawnSync(CLI_EXECUTABLE, ["needle", "f.txt"], {
          cwd: base,
          argv0: "rg",
          encoding: "utf8",
        });

        expect([asRipgrep.status, asRipgrep.stdout]).toEqual([0, "needle\n"]);
        expect(run(CLI_EXECUTABLE, ["--version"], base)).toMatchObject({
          status: 126,
          stdout: "",
        });
      } finally {
        process.execPath = nodeExecutable;
      }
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
