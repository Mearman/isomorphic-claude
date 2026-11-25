import { spawn, spawnSync } from "node:child_process";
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
import { pause, pollUntil } from "providers-contract/polling.ts";
import type { Outcome } from "./driver.ts";
import {
  FILES,
  LARGE_OUTPUT_BYTES,
  MACHINE_TOOLS,
  MARKER_PATTERN,
  SKILL,
  SKILL_TEXT,
  TOOL_CLASSES,
  WORKTREE,
  WRITTEN,
  flow,
  indexOf,
} from "./remote-flow.ts";

/** The assertion of each tool that touches the agent's machine. The tag in square brackets is how a reader of the run's output finds a tool; `[mcp-stdio]` marks the one that needs a program that stays up and is talked to. */
const TOOL_ASSERTIONS: Readonly<Record<string, string>> = {
  Bash: "[tool-Bash] the Bash tool ran a real shell on the agent's machine and wrote the real file",
  Read: "[tool-Read] the Read tool returned the content of a real file on the agent's machine",
  Write: "[tool-Write] the Write tool created a real file in the agent's root",
  Edit: "[tool-Edit] the Edit tool changed the real file in the agent's root",
  Glob: "[tool-Glob] the Glob tool listed the real files, with a ripgrep on the agent's machine",
  Grep: "[tool-Grep] the Grep tool found the real match, with a ripgrep on the agent's machine",
  NotebookEdit: "[tool-NotebookEdit] the NotebookEdit tool rewrote a cell of the real notebook",
  TaskStop: "[tool-TaskStop] the TaskStop tool reported that it stopped the background task",
  Skill: "[tool-Skill] the Skill tool read a skill from the agent's machine",
  EnterWorktree: "[tool-EnterWorktree] the EnterWorktree tool made a real git worktree",
  ExitWorktree:
    "[tool-ExitWorktree] the ExitWorktree tool left the real git worktree and kept its work on disk",
  mcp__e2e__echo:
    "[tool-mcp__e2e__echo][mcp-stdio] a stdio MCP server the CLI started on the agent's machine answered a tool call",
};

const WATCH_ASSERTION =
  "[fs-watch-remote] the CLI's fs.watch heard an edit made on the agent's machine, outside the provider";
const LEFT_ASSERTION = "[agent-clean] no program the run started is left on the agent's machine";
const CLASSIFIED_ASSERTION =
  "[tools-classified] every tool the CLI offered the model is classified";
const BACKGROUND_ASSERTION =
  "[bash-background] a background Bash command returned at once and finished on the agent's machine";
const LARGE_OUTPUT_ASSERTION =
  "[bash-large-output] a Bash command that wrote more than the provider keeps unread returned, bounded, with its exit";
const TIMEOUT_ASSERTION =
  "[bash-timeout] a Bash command that outlived its timeout was reported as timed out and ended";
const STOP_ASSERTION = "[bash-stop] stopping a background task ended its real program";

/** What a caller of the remote flow may ask for beyond its assertions. */
export interface RemoteOptions {
  /** Called with the calls the CLI made on the shimmed fs, child_process, os and process modules (`module.member`, with `!` after a member the shims lack and `~` after one that does nothing yet), when the run ends. Recording is on only when this is given. */
  onCalls?: (calls: readonly string[]) => void;
  /** Extra environment variables for the CLI, on top of the scenario's. */
  env?: Readonly<Record<string, string>>;
  /** Called with the text the stdio MCP server returned for the flow's tool call, which carries the `E2E_PROBE` value the server's own environment held. */
  onMcpResult?: (text: string) => void;
  /** How many stdio MCP servers the CLI is configured with, each of which waits `mcpInitDelayMs` before answering `initialize`; defaults to one that answers at once. */
  mcpServers?: number;
  mcpInitDelayMs?: number;
  /** Called with the trace the servers wrote, one `start` per server the CLI spawned and one `ready` per server that answered `initialize`, in the order they happened. */
  onMcpTrace?: (events: readonly string[]) => void;
}

/** The assertions of the remote flow, in the order they run. `--list` prints these; a run that does not reach one reports it failed. */
export const ASSERTIONS: readonly string[] = [
  "the sandbox agent refuses a client that shows the wrong token",
  "the CLI runs its scripted tool turns through the remote provider and exits 0",
  "the reply is the scripted text after the tool turns",
  CLASSIFIED_ASSERTION,
  ...MACHINE_TOOLS.map((tool) => TOOL_ASSERTIONS[tool] ?? ""),
  BACKGROUND_ASSERTION,
  LARGE_OUTPUT_ASSERTION,
  TIMEOUT_ASSERTION,
  STOP_ASSERTION,
  WATCH_ASSERTION,
  LEFT_ASSERTION,
  "the CLI's own state was written into the agent's root through the provider",
  "nothing was written outside the agent's root",
  "the CLI raised no uncaught error",
];

const TOKEN = "remote-e2e-throwaway-token";
const TIMEOUT_MS = 240_000;
const MS_PER_MINUTE = 60_000;
const REPOSITORY = path.resolve(import.meta.dirname, "..");
const DIST = path.join(REPOSITORY, "dist");
const AGENT_MAIN = path.join(
  path.dirname(path.resolve(REPOSITORY, "../sandbox-agent/package.json")),
  "src",
  "main.ts",
);
const MCP_SERVER = path.join(import.meta.dirname, "mcp-echo-server.ts");
const NOTHING = 0;
const SINGLE_SERVER = 1;
const POLLS = 200;
const POLL_MS = 50;
const SNIPPET = 160;
const ERROR_TAIL = 700;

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
  calls: z.array(z.string()),
  watch: z.object({ heard: z.boolean(), detail: z.string() }),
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

/** The command lines of the programs running on this machine that match `pattern`. */
function runningWith(pattern: string): string[] {
  const listed = spawnSync("ps", ["-eo", "args"], { encoding: "utf8" });
  const matching = new RegExp(pattern);

  return listed.stdout.split("\n").filter((line) => matching.test(line));
}

/** The command lines of the marked programs once none is left, or what is left after the polls. */
async function leftOf(pattern: string): Promise<string[]> {
  return pollUntil(
    () => runningWith(pattern),
    (left) => left.length === NOTHING,
    { attempts: POLLS, delayMs: POLL_MS },
  );
}

/**
 * A directory holding an `rg` that runs the real ripgrep binary. The CLI runs with a home inside the agent's root, and a ripgrep that is only a shim of a version manager (mise) finds its installation through the home, so the shim fails for the CLI where it works for a person; the wrapper names a real binary (a real one on the path, else the one the shim stands for) and leaves the home alone, so ripgrep reads no configuration of the person who runs the test.
 */
function ripgrepDirectory(root: string): string {
  const candidates = (process.env["PATH"] ?? "")
    .split(path.delimiter)
    .map((directory) => path.join(directory, "rg"))
    .filter((candidate) => existsSync(candidate));
  const isShim = (candidate: string): boolean => candidate.includes(`${path.sep}shims${path.sep}`);
  const resolved =
    candidates.find((candidate) => !isShim(candidate)) ??
    spawnSync("mise", ["which", "rg"], { encoding: "utf8" }).stdout.trim();
  if (resolved === "") throw new Error("ripgrep is not on PATH");
  const directory = path.join(root, ".tmp", "bin");
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, "rg"), `#!/bin/sh\nexec ${JSON.stringify(resolved)} "$@"\n`, {
    mode: 0o755,
  });

  return directory;
}

/** Stops the run with a hint when the machine has no ripgrep: the CLI's Glob and Grep run it, and a run without it would prove nothing about them. */
function requireRipgrep(): void {
  if (spawnSync("rg", ["--version"], { encoding: "utf8" }).status !== NOTHING) {
    throw new Error(
      "ripgrep is not on PATH: the CLI's Glob and Grep tools run it on the agent's machine. Install it (brew install ripgrep, apt install ripgrep, or mise use -g ripgrep) and run again",
    );
  }
}

/** Creates the working directory's files, the skill, the git repository the worktree tools need and the MCP configuration; returns the path of the configuration. */
function prepare(
  root: string,
  work: string,
  servers: Readonly<{ count: number; trace: string; initDelayMs: number }>,
): string {
  mkdirSync(work, { recursive: true });
  mkdirSync(path.join(root, "home"));
  writeFileSync(path.join(work, "a.txt"), STARTING_FILES["/work/a.txt"] ?? "");
  writeFileSync(
    path.join(work, FILES.notebook),
    JSON.stringify({
      cells: [
        {
          cell_type: "code",
          id: "c1",
          metadata: {},
          outputs: [],
          execution_count: null,
          source: "print('original')",
        },
      ],
      metadata: {},
      nbformat: 4,
      nbformat_minor: 5,
    }),
  );
  const skills = path.join(work, ".claude", "skills", SKILL);
  mkdirSync(skills, { recursive: true });
  writeFileSync(
    path.join(skills, "SKILL.md"),
    `---\nname: ${SKILL}\ndescription: A skill the end-to-end run calls.\n---\n\n${SKILL_TEXT}\n`,
  );
  const git = (...args: readonly string[]): void => {
    const result = spawnSync(
      "git",
      ["-c", "user.name=e2e", "-c", "user.email=e2e@example.invalid", ...args],
      { cwd: work, encoding: "utf8" },
    );
    if (result.status !== NOTHING) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  };
  git("init", "-q", "-b", "main");
  writeFileSync(path.join(work, ".gitignore"), ".claude/\n");
  git("add", "a.txt", FILES.notebook, ".gitignore");
  git("commit", "-q", "-m", "start");
  // A hook the CLI runs through a shell after each tool call, so the audit sees the calls that run hooks.
  writeFileSync(
    path.join(work, ".claude", "settings.json"),
    JSON.stringify({
      hooks: {
        PostToolUse: [
          { matcher: "*", hooks: [{ type: "command", command: "echo hooked >> hook.log" }] },
        ],
      },
    }),
  );
  const config = path.join(root, "mcp.json");
  writeFileSync(
    config,
    JSON.stringify({
      mcpServers: Object.fromEntries(
        Array.from({ length: servers.count }, (_, index) => [
          index === NOTHING ? "e2e" : `e2e${String(index)}`,
          {
            command: process.execPath,
            args: [MCP_SERVER],
            env: { E2E_TRACE: servers.trace, E2E_INIT_DELAY_MS: String(servers.initDelayMs) },
          },
        ]),
      ),
    }),
  );

  return config;
}

/** The CLI's arguments for the run: the scenario's, with the tools the flow calls allowed and the MCP configuration added. */
function argumentsFor(scenarioArgs: readonly string[], config: string): string[] {
  const allowed = ["Read", "Edit", "Write", "Grep", "Glob", "Bash", "NotebookEdit", "TaskStop"]
    .concat(["Skill", "EnterWorktree", "ExitWorktree", "mcp__e2e__echo"])
    .join(" ");
  const index = scenarioArgs.indexOf("--allowedTools");

  return [
    ...scenarioArgs.map((arg, at) => (at === index + 1 ? allowed : arg)),
    "--mcp-config",
    config,
  ];
}

/**
 * Starts a sandbox agent over a real temporary directory and a mock of the Messages API, runs the CLI bundle against the agent through the remote provider and checks the real directory afterwards. The mock walks every tool the CLI offers that touches the machine, and the run classifies all of them. Returns the outcome of each assertion; both servers and the directory are removed before returning, even after an error.
 */
export async function runRemote(options: Readonly<RemoteOptions> = {}): Promise<Outcome[]> {
  requireRipgrep();
  const outcomes: Outcome[] = [];
  const check = (name: string, ok: boolean, detail: string): void => {
    outcomes.push({ name, ok, detail });
  };
  const parent = realpathSync(mkdtempSync(path.join(tmpdir(), "remote-e2e-")));
  const root = path.join(parent, "sandbox");
  const work = path.join(root, "work");
  const trace = path.join(root, "mcp-trace.log");
  const config = prepare(root, work, {
    count: options.mcpServers ?? SINGLE_SERVER,
    trace,
    initDelayMs: options.mcpInitDelayMs ?? NOTHING,
  });
  const stages = flow(work);
  const mock = await startMockMessages({
    script: "tools",
    workDir: work,
    plan: (context) => stages[context.results.length]?.step(context),
  });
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
      options: {
        auth: { kind: "gateway", port: mock.port },
        model: "mock",
        effort: "medium",
        minutes: TIMEOUT_MS / MS_PER_MINUTE,
        flags: [],
        env: {},
      },
      files: {},
      sessionId: null,
      origin: `http://127.0.0.1:${String(mock.port)}`,
    });
    const done = await runCli({
      bundleUrl: pathToFileURL(path.join(DIST, "cli.browser.mjs")).href,
      assetsPath: path.join(DIST, "assets.json"),
      url: `ws://127.0.0.1:${String(agent.port)}`,
      token: TOKEN,
      args: argumentsFor(scenario.args, config),
      env: {
        ...scenario.env,
        PATH: `${ripgrepDirectory(root)}${path.delimiter}${process.env["PATH"] ?? scenario.env["PATH"] ?? ""}`,
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${String(mock.port)}`,
        HOME: path.join(root, "home"),
        TMPDIR: path.join(root, ".tmp"),
        CLAUDE_CODE_TMPDIR: path.join(root, ".tmp"),
        E2E_PROBE: "held",
        ...options.env,
      },
      cwd: work,
      timeoutMs: TIMEOUT_MS,
      recordCalls: options.onCalls !== undefined,
    });
    options.onCalls?.(done.calls);
    check(
      "the CLI runs its scripted tool turns through the remote provider and exits 0",
      done.exit === 0,
      `exit ${String(done.exit)}; stderr ${JSON.stringify(done.out.stderr.slice(-ERROR_TAIL))}`,
    );
    check(
      "the reply is the scripted text after the tool turns",
      done.out.stdout.includes(TOOLS_DONE_REPLY),
      JSON.stringify(done.out.stdout.slice(-120)),
    );

    const results = mock.toolResults();
    const result = (stage: string): { text: string; isError: boolean } => {
      const found = results[indexOf(stages, stage)];

      return found ?? { text: `<no result: the flow did not reach ${stage}>`, isError: true };
    };
    const showing = (stage: string): string => JSON.stringify(result(stage).text.slice(0, SNIPPET));
    const ok = (stage: string): boolean => !result(stage).isError;
    options.onMcpResult?.(result("mcp").text);
    options.onMcpTrace?.(
      readOrMissing(trace)
        .split("\n")
        .filter((line) => line !== ""),
    );

    const offered = new Set(
      mock.requests.flatMap((request) => [...request.toolNames, ...request.deferredToolNames]),
    );
    const unclassified = [...offered].filter(
      (name) => !Object.hasOwn(TOOL_CLASSES, name) && !name.startsWith("mcp__"),
    );
    const named = (kind: "machine" | "none"): string[] =>
      [...offered].filter((name) => TOOL_CLASSES[name]?.kind === kind).sort();
    check(
      CLASSIFIED_ASSERTION,
      unclassified.length === NOTHING,
      `host=${named("machine").join(",")}; none=${named("none").join(",")}${
        unclassified.length === NOTHING ? "" : `; unclassified=${unclassified.join(",")}`
      }`,
    );

    const edited = readOrMissing(path.join(work, "a.txt"));
    const written = readOrMissing(path.join(work, FILES.note));
    const shell = readOrMissing(path.join(work, FILES.shell)).trim();
    const notebook = readOrMissing(path.join(work, FILES.notebook));
    const worktrees = path.join(work, ".claude", "worktrees", WORKTREE);
    const listed = spawnSync("git", ["worktree", "list", "--porcelain"], {
      cwd: work,
      encoding: "utf8",
    });
    const listsWorktree = listed.stdout.includes(worktrees);
    const facts: Readonly<Record<string, readonly [boolean, string]>> = {
      Bash: [shell === "shim-ok" && ok("bash"), JSON.stringify(shell)],
      Read: [result("read").text.includes("alpha line") && ok("read"), showing("read")],
      Write: [written === WRITTEN && ok("write"), JSON.stringify(written)],
      Edit: [edited.startsWith("omega line") && ok("edit"), JSON.stringify(edited)],
      Glob: [
        result("glob").text.includes("a.txt") && result("glob").text.includes(FILES.note),
        showing("glob"),
      ],
      Grep: [result("grep").text.includes("omega") && ok("grep"), showing("grep")],
      NotebookEdit: [
        notebook.includes("edited-by-the-notebook-tool") && ok("notebook"),
        JSON.stringify(notebook.slice(0, SNIPPET)),
      ],
      TaskStop: [ok("stop"), showing("stop")],
      Skill: [ok("skill"), showing("skill")],
      EnterWorktree: [ok("enter-worktree"), showing("enter-worktree")],
      ExitWorktree: [
        ok("exit-worktree") && existsSync(path.join(worktrees, ".git")) && listsWorktree,
        showing("exit-worktree"),
      ],
      mcp__e2e__echo: [result("mcp").text.includes("pong:ping") && ok("mcp"), showing("mcp")],
    };
    for (const tool of MACHINE_TOOLS) {
      const [held, detail] = facts[tool] ?? [false, "no check for this tool"];
      check(
        TOOL_ASSERTIONS[tool] ?? tool,
        held && offered.has(tool) && !unclassified.includes(tool),
        offered.has(tool) ? detail : `${tool} was never offered to the model`,
      );
    }

    const background = readOrMissing(path.join(work, FILES.background)).trim();
    check(
      BACKGROUND_ASSERTION,
      ok("background") &&
        /background/i.test(result("background").text) &&
        !result("background").text.includes("background-done") &&
        background === "background-done" &&
        result("wait").text.includes("background-done"),
      `${showing("background")}; file ${JSON.stringify(background)}`,
    );
    check(
      LARGE_OUTPUT_ASSERTION,
      ok("large-output") &&
        result("large-output").text.length > NOTHING &&
        result("large-output").text.length < LARGE_OUTPUT_BYTES,
      `${String(result("large-output").text.length)} characters returned of ${String(LARGE_OUTPUT_BYTES)} written; ${showing("large-output")}`,
    );
    check(
      TIMEOUT_ASSERTION,
      /timed out/i.test(result("timeout").text) && result("check-timeout").text.trim() === "0",
      `${showing("timeout")}; left ${showing("check-timeout")}`,
    );
    check(
      STOP_ASSERTION,
      ok("stop") && result("check-stop").text.trim() === "0",
      `${showing("stop")}; left ${showing("check-stop")}`,
    );
    check(WATCH_ASSERTION, done.watch.heard, done.watch.detail);
    await pause();
    const left = await leftOf(MARKER_PATTERN);
    check(
      LEFT_ASSERTION,
      left.length === NOTHING,
      left.length === NOTHING ? "none" : left.join(" | "),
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
