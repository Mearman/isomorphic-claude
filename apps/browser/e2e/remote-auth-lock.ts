/**
 * Whether two CLI processes on one machine share one run of the sign-in refresh command: both run at once through the remote provider, with one home, on the Bedrock route with an identity check that does not succeed (the AWS client's requests have no network here), so each wants the command run.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { buildScenario } from "claude-runtime/host/scenario.ts";
import { TEXT_REPLY, startMockMessages } from "claude-runtime/testing/mock-server.ts";
import { DIST, TOKEN, runCli, startAgent } from "./remote-agent.ts";

const SESSIONS = 2;
/** What the CLI writes to its debug log when it checks its identity, which is after it notes the time a later refresh must be newer than, and before it asks for the refresh. */
const IDENTITY_CHECK_LINE = "Fetching AWS caller identity for AWS auth refresh command";
const WATCH_MS = 100;
const TIMEOUT_MS = 240_000;
const MS_PER_MINUTE = 60_000;
/** How many tenths of a second the refresh command waits to be released before it gives up. */
const RELEASE_WAIT_TENTHS = 900;

/** What the two runs showed. */
export interface SharedRefresh {
  /** How many times the refresh command ran on the machine. */
  readonly commandRuns: number;
  /** Whether both processes checked their identity, exited 0 and printed the model's reply. */
  readonly bothFinished: boolean;
  readonly detail: string;
}

/**
 * Runs two CLI processes at once against one machine and one home. The refresh command counts itself and then waits until both processes have started their identity check, so whichever runs the command first, the other asks while it is still running.
 * @param env - Extra environment for both processes.
 */
export async function runSharedRefresh(
  env: Readonly<Record<string, string>>,
): Promise<SharedRefresh> {
  const parent = realpathSync(mkdtempSync(path.join(tmpdir(), "remote-auth-")));
  const root = path.join(parent, "sandbox");
  const work = path.join(root, "work");
  const home = path.join(root, "home");
  const counter = path.join(root, "refresh.log");
  const release = path.join(root, "refresh.release");
  mkdirSync(work, { recursive: true });
  mkdirSync(path.join(home, ".claude"), { recursive: true });
  mkdirSync(path.join(root, ".tmp"));
  writeFileSync(
    path.join(home, ".claude", "settings.json"),
    JSON.stringify({
      awsAuthRefresh: `echo run >> '${counter}'; n=0; while [ ! -e '${release}' ] && [ $n -lt ${String(RELEASE_WAIT_TENTHS)} ]; do sleep 0.1; n=$((n+1)); done`,
    }),
  );
  const logs = Array.from({ length: SESSIONS }, (_, session) =>
    path.join(root, `debug-${String(session)}.log`),
  );
  const asked = (): number =>
    logs.filter((log) => existsSync(log) && readFileSync(log, "utf8").includes(IDENTITY_CHECK_LINE))
      .length;
  const watch = setInterval(() => {
    if (asked() === SESSIONS) writeFileSync(release, "");
  }, WATCH_MS);
  const mock = await startMockMessages({ workDir: work, bedrockStream: "eventstream" });
  // An agent serves one client at a time, so each process gets its own over the same root: the same machine and the same files.
  const agents = await Promise.all(Array.from({ length: SESSIONS }, async () => startAgent(root)));
  try {
    const mockUrl = `http://127.0.0.1:${String(mock.port)}`;
    const scenario = buildScenario({
      prompt: "say something",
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
      origin: mockUrl,
    });
    const runs = await Promise.all(
      agents.map(async (agent, session) =>
        runCli({
          bundleUrl: pathToFileURL(path.join(DIST, "cli.browser.mjs")).href,
          assetsPath: path.join(DIST, "assets.json"),
          url: `ws://127.0.0.1:${String(agent.port)}`,
          token: TOKEN,
          args: [...scenario.args, "--debug-file", logs[session] ?? ""],
          env: {
            ...scenario.env,
            HOME: home,
            TMPDIR: path.join(root, ".tmp"),
            CLAUDE_CODE_TMPDIR: path.join(root, ".tmp"),
            CLAUDE_CODE_USE_BEDROCK: "1",
            ANTHROPIC_BEDROCK_BASE_URL: mockUrl,
            AWS_REGION: "us-east-1",
            AWS_ACCESS_KEY_ID: "AKIAEXAMPLEEXAMPLE00",
            AWS_SECRET_ACCESS_KEY: "throwaway-secret-key",
            ...env,
          },
          cwd: work,
          timeoutMs: TIMEOUT_MS,
          recordCalls: false,
        }),
      ),
    );
    const commandRuns = existsSync(counter)
      ? readFileSync(counter, "utf8")
          .split("\n")
          .filter((line) => line !== "").length
      : 0;

    return {
      commandRuns,
      bothFinished:
        asked() === SESSIONS &&
        runs.every((run) => run.exit === 0 && run.out.stdout.includes(TEXT_REPLY)),
      detail: `${String(commandRuns)} command runs, ${String(asked())} sessions checked their identity, exits ${runs.map((run) => String(run.exit)).join(" and ")}; errors ${JSON.stringify(runs.flatMap((run) => run.errors))}`,
    };
  } finally {
    clearInterval(watch);
    await Promise.all(agents.map(async (agent) => agent.stop()));
    await mock.close();
    rmSync(parent, { recursive: true, force: true });
  }
}
