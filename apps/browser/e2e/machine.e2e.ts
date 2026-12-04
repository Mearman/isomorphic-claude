/**
 * Drives the page with a sandbox agent chosen as the machine its tools work on: the CLI sees a real shell, git, ripgrep and programs, so hooks run, a session can start in a git worktree, and the settings that act only on such a machine take effect. Each run gets a fresh agent over a temporary git repository; the page keeps one browser throughout.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import type { Page } from "playwright-core";
import { STARTING_FILES } from "claude-runtime/host/scenario.ts";
import { startMockMessages } from "claude-runtime/testing/mock-server.ts";
import type { Step, StepContext } from "claude-runtime/testing/mock-server.ts";
import { startHarness } from "../src/testing/browser-harness.ts";
import type { Outcome } from "./driver.ts";
import { textOf } from "./driver.ts";
import { runWith, startNewConversation } from "./effects.e2e.ts";
import {
  MACHINE_CASES,
  bubblewrapBinary,
  ripgrepBinary,
  type MachineCase,
  type MachineConditions,
  type MachineDirs,
  type MachineSettings,
  type MachineView,
} from "./machine-cases.ts";
import { machineText } from "./machine-support.ts";
import { runAtTerminal } from "./terminal-run.ts";
import { startAgent } from "./remote-agent.ts";

/** Narrows the cases to those whose names contain this text. */
const ONLY = process.env["MACHINE_ONLY"];

/** The name of a case's assertion, with the names it shows or checks. */
export function caseName(machineCase: Readonly<MachineCase>): string {
  return machineCase.kind === "effect"
    ? `[effect:${machineCase.covers.join("+")}] on a sandbox agent the run with the setting shows it and the run without it does not`
    : `[limit:${machineCase.names.join("+")}] on a sandbox agent the run with the setting observes what the run without it does`;
}

const CORE = {
  realGit:
    "[machine-real-git] a Bash step on the sandbox agent runs the machine's git, not the shim's",
  hook: "[machine-hook] a Stop hook script on the sandbox agent runs when the turn ends",
  memory:
    "[machine-memory-default] with the machine set back to memory the page runs the in-memory machine again",
  token:
    "[machine-token-not-kept] the agent's token is in no stored database, web storage or address, and a reload clears the field",
  errors: "the page raised no errors",
} as const;

/** The cases this run drives. */
function chosen(): readonly MachineCase[] {
  return ONLY === undefined
    ? MACHINE_CASES
    : MACHINE_CASES.filter((machineCase) => caseName(machineCase).includes(ONLY));
}

export const ASSERTIONS: readonly string[] = [
  CORE.realGit,
  CORE.hook,
  ...chosen().map(caseName),
  CORE.memory,
  CORE.token,
  CORE.errors,
];

/** How long the page may take to render its first control after it loads. */
const PAGE_READY_TIMEOUT_MS = 30_000;

/** A machine for one run: a fresh agent over a temporary git repository, and how to stop it and remove the directory. */
interface Machine {
  readonly dirs: MachineDirs;
  readonly port: number;
  readonly token: string;
  stop: () => Promise<void>;
}

/** Starts a fresh machine: the root is the CLI's home, the working directory a git repository holding the page's starting file, and a directory first on the agent's path holds an `rg` that runs the real ripgrep without the version manager's shim, which would read the person's home. */
async function startMachine(conditions: Readonly<MachineConditions>): Promise<Machine> {
  const parent = realpathSync(mkdtempSync(path.join(tmpdir(), "machine-e2e-")));
  const root = path.join(parent, "sandbox");
  const work = path.join(root, "work");
  const bin = path.join(root, ".tmp", "bin");
  mkdirSync(work, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, "rg"), `#!/bin/sh\nexec ${JSON.stringify(ripgrepBinary())} "$@"\n`, {
    mode: 0o755,
  });
  const bubblewrap = bubblewrapBinary();
  if (bubblewrap !== undefined) {
    writeFileSync(path.join(bin, "bwrap"), `#!/bin/sh\nexec ${JSON.stringify(bubblewrap)} "$@"\n`, {
      mode: 0o755,
    });
  }
  writeFileSync(path.join(work, "a.txt"), STARTING_FILES["/work/a.txt"] ?? "");
  writeFileSync(path.join(work, ".gitignore"), ".claude/\n");
  const git = (...args: readonly string[]): void => {
    const result = spawnSync(
      "git",
      ["-c", "user.name=e2e", "-c", "user.email=e2e@example.invalid", ...args],
      {
        cwd: work,
        encoding: "utf8",
      },
    );
    if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  };
  git("init", "-q", "-b", "main");
  git("add", "a.txt", ".gitignore");
  git("commit", "-q", "-m", "start");
  const dirs = { root, work, bin };
  conditions.prepare?.(dirs);
  const token = randomBytes(24).toString("hex");
  const agent = await startAgent(root, {
    token,
    cwd: work,
    env: {
      PATH: `${bin}${path.delimiter}${process.env["PATH"] ?? ""}`,
      LANG: "C.UTF-8",
      ...conditions.agentEnv?.(dirs),
    },
    ...(conditions.network === undefined ? {} : { allowNet: true }),
  });

  return {
    dirs,
    port: agent.port,
    token,
    stop: async () => {
      await agent.stop();
      rmSync(parent, { recursive: true, force: true });
    },
  };
}

/** The words with `{root}` and `{work}` replaced by the machine's directories, `{mock}` by the origin of the mock at `mockPort` and each of `values` by its value. */
function placed(
  text: string | undefined,
  dirs: Readonly<MachineDirs>,
  mockPort: number,
  values: Readonly<Record<string, string>> = {},
): string {
  return Object.entries(values).reduce(
    (words, [name, value]) => words.replaceAll(`{${name}}`, value),
    (text ?? "")
      .replaceAll("{root}", dirs.root)
      .replaceAll("{work}", dirs.work)
      .replaceAll("{mock}", `http://127.0.0.1:${String(mockPort)}`),
  );
}

/** Picks the machine kind on the page. */
async function chooseMachine(page: Page, kind: "memory" | "remote"): Promise<void> {
  if ((await textOf(page, "machine-kind")).includes(kind)) return;
  await page.click("#machine-kind");
  await page.getByRole("option", { name: kind, exact: true }).click();
}

/** Every token any run used, so the storage check can look for each. */
const tokens: string[] = [];

/** Runs one message on the page against a fresh machine: the conditions, plus the setting when given, with the mock walking the plan. Resolves with what `judge` makes of what the run showed; the machine is removed afterwards. */
async function runOnMachine<T>(
  page: Page,
  conditions: Readonly<MachineConditions>,
  { setting, loaded }: Readonly<{ setting?: MachineSettings; loaded: boolean }>,
  judge: (view: Readonly<MachineView>) => T,
): Promise<T> {
  const machine = await startMachine(conditions);
  tokens.push(machine.token);
  const { plan } = conditions;
  const mock = await startMockMessages({
    script: plan === undefined ? "text" : "tools",
    workDir: machine.dirs.work,
    ...(plan === undefined ? {} : { plan }),
  });
  const servers = await conditions.servers?.({ dirs: machine.dirs, mockPort: mock.port });
  const values = servers?.values ?? {};
  try {
    await startNewConversation(page);
    await chooseMachine(page, "remote");
    await page.fill("#machine-port", String(machine.port));
    await page.fill("#machine-token", machine.token);
    const { setup } = conditions;
    if (setup !== undefined) {
      const first = await startMockMessages({
        script: setup.plan === undefined ? "text" : "tools",
        workDir: machine.dirs.work,
        ...(setup.plan === undefined ? {} : { plan: setup.plan }),
      });
      try {
        await runWith(page, first.port, "prepare the machine", {
          flags: placed(setup.flags, machine.dirs, first.port),
          env: placed(setup.env, machine.dirs, first.port),
          loaded,
        });
      } finally {
        await first.close();
      }
    }
    const words = (key: "flags" | "env", separator: string): string =>
      [conditions[key], setting?.[key]]
        .filter((part) => part !== undefined)
        .map((part) => placed(part, machine.dirs, mock.port, values))
        .join(separator);
    const { terminal } = conditions;
    if (terminal !== undefined) {
      // An interactive run draws on the page's terminal while its tools run on the agent.
      await page.click("#interactive");
      // The terminal's model requests go to this case's mock, through the page's gateway field.
      await page.fill("#gateway", String(mock.port));
      try {
        const shown = await runAtTerminal(
          page,
          mock,
          {
            flags: words("flags", " "),
            env: words("env", "\n"),
            steps: terminal.steps,
            ...(terminal.stopAt === undefined ? {} : { stopAt: terminal.stopAt }),
          },
          !(loaded || setup !== undefined),
        );

        // The view is judged while the machine still holds the files the run left.
        return judge({
          status: shown.status,
          raw: "",
          screens: shown.screens,
          tty: shown.tty,
          requests: mock.requests,
          toolResults: mock.toolResults(),
          dirs: machine.dirs,
          serverLog: servers?.log() ?? [],
        });
      } catch (error) {
        console.log(`TERMINAL CASE ERROR ${String(error).slice(0, 1800)}`);
        throw error;
      } finally {
        // The next case starts on a page with no run, the terminal off and the machine unselected, whatever this one ended on.
        const stop = page.locator("#stop");
        if ((await stop.count()) > 0 && (await stop.isEnabled())) await stop.click();
        await page.waitForFunction(
          () => (document.querySelector("#status")?.textContent.trim() ?? "").startsWith("exit "),
          undefined,
          { timeout: 60_000 },
        );
        await page.click("#interactive");
      }
    }
    const run = await runWith(page, mock.port, conditions.prompt ?? "probe the machine", {
      flags: words("flags", " "),
      env: words("env", "\n"),
      loaded: loaded || setup !== undefined,
      ...(conditions.exact === undefined ? {} : { exact: true }),
      ...(conditions.signIn === undefined ? {} : { signIn: true }),
    });

    // The view is judged while the machine still holds the files the run left.
    return judge({
      status: run.status,
      raw: run.raw,
      screens: {},
      tty: "",
      requests: mock.requests,
      toolResults: mock.toolResults(),
      dirs: machine.dirs,
      serverLog: servers?.log() ?? [],
    });
  } finally {
    await servers?.close();
    await mock.close();
    await machine.stop();
  }
}

/** A plan that makes one call, then finishes. */
function once(step: Step): (context: Readonly<StepContext>) => Step | undefined {
  return ({ results }) => (results.length === 0 ? step : undefined);
}

/** The first tool result of a run, cut short for a detail. */
function firstResult(view: Readonly<MachineView>): string {
  return JSON.stringify((view.toolResults[0]?.text ?? "<no result>").slice(0, 300));
}

/** A detail that says where a run went when it did not show what was asked. */
function describeRun(view: Readonly<MachineView>): string {
  return `status "${view.status}", ${String(view.requests.length)} requests, first result ${firstResult(view)}, stream tail ${JSON.stringify(view.raw.slice(-400))}`;
}

/** Everything in the page's IndexedDB databases and web storage, as one text. */
async function storedText(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const decoder = new TextDecoder();
    const text = (value: unknown): string =>
      value instanceof ArrayBuffer || ArrayBuffer.isView(value)
        ? decoder.decode(value)
        : JSON.stringify(value);
    const settle = async <T>(request: IDBRequest<T>): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        request.addEventListener("success", () => {
          resolve(request.result);
        });
        request.addEventListener("error", () => {
          reject(request.error ?? new Error("request failed"));
        });
      });
    const names = (await indexedDB.databases()).flatMap(({ name }) =>
      name === undefined ? [] : [name],
    );
    const rows = await Promise.all(
      names.map(async (name) => {
        const database = await settle(indexedDB.open(name));
        const all = await Promise.all(
          Array.from(database.objectStoreNames).map(async (store) =>
            settle(database.transaction(store).objectStore(store).getAll()),
          ),
        );
        database.close();

        return all.flat().map(text);
      }),
    );

    return [
      JSON.stringify(localStorage),
      JSON.stringify(sessionStorage),
      window.location.href,
      ...rows.flat(),
    ].join("\n");
  });
}

/** Runs one case on the page, without its setting and then with it, each on a fresh machine, and judges it. */
async function runCase(page: Page, machineCase: Readonly<MachineCase>): Promise<Outcome> {
  const name = caseName(machineCase);
  const given = machineCase.given ?? {};
  try {
    if (machineCase.kind === "effect") {
      const without = await runOnMachine(page, given, { loaded: true }, (view) => ({
        shown: machineCase.shows(view),
        run: describeRun(view),
      }));
      const withSetting = await runOnMachine(
        page,
        given,
        { setting: machineCase.setting, loaded: true },
        (view) => ({
          shown: machineCase.shows(view),
          run: describeRun(view),
        }),
      );

      return {
        name,
        ok: withSetting.shown !== undefined && without.shown === undefined,
        detail:
          without.shown !== undefined
            ? `the run without the setting showed it too: ${without.shown}`
            : (withSetting.shown ?? `with: ${withSetting.run}; without: ${without.run}`),
      };
    }
    const without = await runOnMachine(page, given, { loaded: true }, machineCase.observe);
    const withSetting = await runOnMachine(
      page,
      given,
      { setting: machineCase.setting, loaded: true },
      machineCase.observe,
    );

    return {
      name,
      ok: without !== "" && without === withSetting,
      detail: `without: ${JSON.stringify(without.slice(0, 600))}; with: ${JSON.stringify(withSetting.slice(0, 600))}`,
    };
  } catch (error) {
    return { name, ok: false, detail: String(error).slice(0, 1500) };
  }
}

/**
 * Starts the page server with the prebuilt bundle and one browser, and drives every assertion: the machine's own git and a hook script, each case without and with its setting, the in-memory machine afterwards, and that no token was kept. Returns the outcome of each; every agent, mock and browser is stopped before returning, even after an error.
 */
export async function runMachine(): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  const check = (name: string, ok: boolean, detail: string): void => {
    console.log(`CASE ${ok ? "ok" : "FAIL"} ${name}`);
    outcomes.push({ name, ok, detail });
  };
  const harness = await startHarness({ mock: ["text"] });
  try {
    const { page, errors } = await harness.launchBrowser();
    {
      await page.waitForSelector("#prompt", { timeout: PAGE_READY_TIMEOUT_MS });
      const git = await runOnMachine(
        page,
        {
          plan: once({
            tool: "Bash",
            input: { command: "git --version; git status --short --branch", description: "probe" },
          }),
        },
        { loaded: false },
        (view) => {
          const text = view.toolResults[0]?.text ?? "";

          return {
            ok:
              text.startsWith("git version ") &&
              !text.includes("(shim)") &&
              text.includes("## main"),
            detail: describeRun(view),
          };
        },
      );
      check(CORE.realGit, git.ok, git.detail);

      const hooked = await runOnMachine(
        page,
        {
          prepare: (dirs) => {
            const hooks = path.join(dirs.work, ".claude");
            mkdirSync(hooks, { recursive: true });
            writeFileSync(
              path.join(hooks, "stop-hook.sh"),
              '#!/bin/sh\necho STOP-HOOK-RAN >> "$CLAUDE_PROJECT_DIR/hooks.log"\n',
              { mode: 0o755 },
            );
            writeFileSync(
              path.join(hooks, "settings.json"),
              JSON.stringify({
                hooks: {
                  Stop: [
                    {
                      hooks: [
                        { type: "command", command: '"$CLAUDE_PROJECT_DIR"/.claude/stop-hook.sh' },
                      ],
                    },
                  ],
                },
              }),
            );
          },
        },
        { loaded: true },
        (view) => {
          const log = machineText(path.join(view.dirs.work, "hooks.log"));

          return {
            ok: log.includes("STOP-HOOK-RAN"),
            detail: `hooks.log ${JSON.stringify(log)}; ${describeRun(view)}`,
          };
        },
      );
      check(CORE.hook, hooked.ok, hooked.detail);

      // One case at a time: the page holds one run at once.
      await chosen().reduce<Promise<void>>(async (previous, machineCase) => {
        await previous;
        const errorsBefore = errors.length;
        const outcome = await runCase(page, machineCase);
        const expectedError = machineCase.given?.expectedConsoleError;
        if (expectedError !== undefined) {
          for (let index = errors.length - 1; index >= errorsBefore; index -= 1) {
            if (expectedError.test(errors[index] ?? "")) errors.splice(index, 1);
          }
        }
        check(outcome.name, outcome.ok, outcome.detail);
      }, Promise.resolve());

      await startNewConversation(page);
      await chooseMachine(page, "memory");
      const mock = await startMockMessages({
        script: "tools",
        plan: once({ tool: "Bash", input: { command: "git --version", description: "probe" } }),
      });
      try {
        const run = await runWith(page, mock.port, "probe the page's machine", { loaded: true });
        const text = mock.toolResults()[0]?.text ?? "";
        check(
          CORE.memory,
          run.status === "exit 0" && text.includes("(shim)"),
          `status "${run.status}", result ${JSON.stringify(text.slice(0, 200))}`,
        );
      } finally {
        await mock.close();
      }

      const stored = await storedText(page);
      const kept = tokens.filter((token) => stored.includes(token));
      await chooseMachine(page, "remote");
      await page.reload();
      await page.waitForSelector("#prompt", { timeout: PAGE_READY_TIMEOUT_MS });
      const fieldAfterReload = await page.locator("#machine-token").count();
      check(
        CORE.token,
        stored.length > 0 && kept.length === 0 && fieldAfterReload === 0,
        `${String(stored.length)} characters of stored text searched for ${String(tokens.length)} tokens, ${String(kept.length)} found; token field count after reload ${String(fieldAfterReload)}`,
      );
    }
    check(
      CORE.errors,
      errors.length === 0,
      errors.length === 0 ? "none" : errors.join(" | ").slice(0, 400),
    );
  } finally {
    await harness.close();
  }

  return outcomes;
}
