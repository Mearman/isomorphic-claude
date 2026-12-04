import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { manifestSchema } from "claude-runtime/docs-coverage/coverage.ts";
import type { ClientRequest } from "node-shims/shims/http-client.ts";
import { https, net } from "node-shims/shims/netstubs.ts";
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
    // Claude in Chrome's native-messaging host is a program outside the process that connects to a path the CLI listens on.
    names: ["--chrome", "CLAUDE_CODE_ENABLE_CFC"],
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
