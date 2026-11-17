import { spawn } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { z } from "zod";
import { buildScenario, STARTING_FILES } from "claude-runtime/host/scenario.ts";
import { startMockMessages, TOOLS_DONE_REPLY } from "claude-runtime/testing/mock-server.ts";
import type { Outcome } from "./driver.ts";

/** The assertions of the remote flow, in the order they run. `--list` prints these; a run that does not reach one reports it failed. */
export const ASSERTIONS: readonly string[] = [
  "the sandbox agent refuses a client that shows the wrong token",
  "the CLI runs its scripted tool turns through the remote provider and exits 0",
  "the reply is the scripted text after the tool turns",
  "every scripted tool call came back to the model as the result it should give",
  "the Edit tool changed the real file in the agent's root",
  "the Bash tool ran a real shell on the agent's machine and wrote the real file",
  "the CLI's own state was written into the agent's root through the provider",
  "nothing was written outside the agent's root",
  "the CLI raised no uncaught error",
];

const TOKEN = "remote-e2e-throwaway-token";
const TIMEOUT_MS = 240_000;
const REPOSITORY = path.resolve(import.meta.dirname, "..");
const DIST = path.join(REPOSITORY, "dist");
const AGENT_MAIN = path.join(
  path.dirname(path.resolve(REPOSITORY, "../sandbox-agent/package.json")),
  "src",
  "main.ts",
);
const NOTHING = 0;
/** The tool calls the mock scripts: Read, Edit, Grep and Bash. */
const TOOL_STEPS = 4;

/** A sandbox agent started as its own process, and how to stop it. */
interface Agent {
  readonly port: number;
  stop: () => Promise<void>;
}

/** Starts the sandbox agent as a separate process confined to `root`, with the token in its environment, and reads its port from the line it prints. */
async function startAgent(root: string): Promise<Agent> {
  const child = spawn(process.execPath, [AGENT_MAIN, "--root", root, "--allow-exec"], {
    env: { ...process.env, SANDBOX_AGENT_TOKEN: TOKEN },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const port = await new Promise<number>((resolve, reject) => {
    child.stdout.once("data", (chunk: Buffer) => {
      resolve(z.object({ port: z.number() }).parse(JSON.parse(chunk.toString())).port);
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      reject(new Error(`the sandbox agent exited with ${String(code)} before it listened`));
    });
  });

  return {
    port,
    stop: async () => {
      child.removeAllListeners("exit");
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        child.once("exit", () => {
          resolve();
        });
      });
    },
  };
}

/** What the CLI worker reports when it ends. */
const doneSchema = z.object({
  exit: z.number().nullable(),
  out: z.object({ stdout: z.string(), stderr: z.string() }),
  errors: z.array(z.string()),
});

/** Runs the CLI bundle in a worker against the agent and resolves with how it ended. */
async function runCli(
  settings: Readonly<Record<string, unknown>>,
): Promise<z.infer<typeof doneSchema>> {
  const worker = new Worker(new URL("./remote-cli.worker.ts", import.meta.url), {
    workerData: settings,
  });

  return new Promise<z.infer<typeof doneSchema>>((resolve, reject) => {
    worker.once("message", (message: unknown) => {
      resolve(doneSchema.parse(message));
    });
    worker.once("error", reject);
  }).finally(() => {
    void worker.terminate();
  });
}

/** The text of a file, or `<missing>` when it does not exist, so a failed assertion can say what it found. */
function readOrMissing(file: string): string {
  return existsSync(file) ? readFileSync(file, "utf8") : "<missing>";
}

/** Every path below `directory`, relative to it. */
function listing(directory: string): string[] {
  return readdirSync(directory, { recursive: true }).map(String).sort();
}

/**
 * Starts a sandbox agent over a real temporary directory and a mock of the Messages API, runs the CLI bundle against the agent through the remote provider and checks the real directory afterwards. Returns the outcome of each assertion; both servers and the directory are removed before returning, even after an error.
 */
export async function runRemote(): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  const check = (name: string, ok: boolean, detail: string): void => {
    outcomes.push({ name, ok, detail });
  };
  const parent = realpathSync(mkdtempSync(path.join(tmpdir(), "remote-e2e-")));
  const root = path.join(parent, "sandbox");
  const work = path.join(root, "work");
  mkdirSync(work, { recursive: true });
  mkdirSync(path.join(root, "home"));
  writeFileSync(path.join(work, "a.txt"), STARTING_FILES["/work/a.txt"] ?? "");
  const mock = await startMockMessages({ script: "tools", workDir: work });
  const agent = await startAgent(root);
  try {
    const { connect } = await import("provider-remote/websocket-transport.ts");
    const refused = await connect(`ws://127.0.0.1:${String(agent.port)}`, { token: "wrong" }).then(
      () => "accepted",
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    check(
      "the sandbox agent refuses a client that shows the wrong token",
      refused !== "accepted",
      refused,
    );

    const scenario = buildScenario({
      prompt: "walk the tools",
      options: { port: mock.port, model: "mock", effort: "medium", minutes: TIMEOUT_MS / 60_000 },
      files: {},
      sessionId: null,
      origin: `http://127.0.0.1:${String(mock.port)}`,
    });
    const done = await runCli({
      bundleUrl: pathToFileURL(path.join(DIST, "cli.browser.mjs")).href,
      assetsPath: path.join(DIST, "assets.json"),
      url: `ws://127.0.0.1:${String(agent.port)}`,
      token: TOKEN,
      args: scenario.args,
      env: {
        ...scenario.env,
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${String(mock.port)}`,
        HOME: path.join(root, "home"),
        TMPDIR: path.join(root, ".tmp"),
        CLAUDE_CODE_TMPDIR: path.join(root, ".tmp"),
      },
      cwd: work,
      timeoutMs: TIMEOUT_MS,
    });
    check(
      "the CLI runs its scripted tool turns through the remote provider and exits 0",
      done.exit === 0,
      `exit ${String(done.exit)}; stderr ${JSON.stringify(done.out.stderr.slice(-700))}`,
    );
    check(
      "the reply is the scripted text after the tool turns",
      done.out.stdout.includes(TOOLS_DONE_REPLY),
      JSON.stringify(done.out.stdout.slice(-120)),
    );
    const results = mock.requests.flatMap((request) =>
      request.result === undefined ? [] : [request.result],
    );
    const [read, edit, grep, bash] = results;
    // Grep needs a real ripgrep on the agent's machine: the result is either its match or the CLI's own report that the machine has none, and either proves the tool ran against the agent's PATH.
    const grepReachedTheAgent =
      grep?.includes("omega") === true || grep?.includes("ripgrep not found") === true;
    check(
      "every scripted tool call came back to the model as the result it should give",
      results.length === TOOL_STEPS &&
        read?.includes("alpha line") === true &&
        edit?.includes("updated successfully") === true &&
        grepReachedTheAgent &&
        bash?.includes("completed") === true,
      JSON.stringify(results.map((result) => result.slice(0, 80))),
    );
    const edited = readOrMissing(path.join(work, "a.txt"));
    check(
      "the Edit tool changed the real file in the agent's root",
      edited.startsWith("omega line"),
      JSON.stringify(edited),
    );
    const written = readOrMissing(path.join(work, "b.txt")).trim();
    check(
      "the Bash tool ran a real shell on the agent's machine and wrote the real file",
      written === "shim-ok",
      JSON.stringify(written),
    );
    const home = listing(path.join(root, "home"));
    check(
      "the CLI's own state was written into the agent's root through the provider",
      home.length > NOTHING,
      `${String(home.length)} entries under home`,
    );
    const outside = listing(parent).filter((entry) => !entry.startsWith("sandbox"));
    check(
      "nothing was written outside the agent's root",
      outside.length === NOTHING,
      outside.length === NOTHING ? "only sandbox" : outside.join(", "),
    );
    check(
      "the CLI raised no uncaught error",
      done.errors.length === NOTHING,
      done.errors.join(" | ") || "none",
    );
  } finally {
    await agent.stop();
    await mock.close();
    rmSync(parent, { recursive: true, force: true });
  }

  return outcomes;
}
