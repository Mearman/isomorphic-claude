import type { Page } from "playwright-core";
import { startMockMessages, type MockMessages } from "claude-runtime/testing/mock-server.ts";
import { assertPrebuiltBundleUsed, startHarness } from "../src/testing/browser-harness.ts";
import {
  chooseKind,
  openAdvancedOptions,
  setGateway,
  waitForPage,
  type Outcome,
} from "./driver.ts";
import { SIGNED_IN_TOKEN } from "./effect-cases/types.ts";
import { runWith } from "./effects.e2e.ts";
import { TERMINAL_CASES } from "./terminal-cases/cases.ts";
import { SIGN_IN_PROMPT } from "./terminal-cases/sign-in.ts";
import { terminalFingerprint } from "./terminal-cases/fingerprint.ts";
import { terminalSlice } from "./terminal-cases/slices.ts";
import type { TerminalCase, TerminalConditions } from "./terminal-cases/types.ts";
import { assertSetupRan, SETUP_PERMISSIONS } from "./effect-cases/types.ts";
import { differences } from "./effect-cases/limit-fingerprint.ts";
import {
  recordTerminalOutput,
  runAtTerminal,
  SCREEN_TIMEOUT_MS,
  type TerminalStep,
  type TerminalView,
} from "./terminal-run.ts";

/** How long the page may take to render its first control. */
const PAGE_READY_TIMEOUT_MS = 30_000;

/** The message most cases send at the prompt. */
const MESSAGE: TerminalStep = { kind: "message", text: "hello from the page" };

/** The cases this run drives: `TERMINAL_SLICE=from:to` narrows them to those positions, as each CI job does. */
const CHOSEN = terminalSlice(TERMINAL_CASES, process.env["TERMINAL_SLICE"]);

/** A development aid, `TERMINAL_WITHOUT=1`: each effect case runs without its settings and passes only when it then shows nothing, which proves the case could fail. */
const WITHOUT = process.env["TERMINAL_WITHOUT"] === "1";

/** The assertion a case makes. */
function assertionOf(terminalCase: Readonly<TerminalCase>): string {
  if (terminalCase.kind === "effect") {
    return `[effect:${terminalCase.covers.join("+")}] an interactive run shows it`;
  }

  return terminalCase.kind === "limit"
    ? `[limit] ${terminalCase.title}: an interactive run shows nothing of them`
    : `[limit] ${terminalCase.title}: an interactive run shows the failure`;
}

/** Whether this run makes the claude.ai sign-in check: a whole run does, of a run in parts the part that starts at the first case, and any run with a case under Claude Code's own sign-in, which the check leaves signed in. */
const SIGNS_IN =
  (process.env["TERMINAL_SLICE"] ?? "0:").startsWith("0:") ||
  CHOSEN.some((terminalCase) => terminalCase.kind === "effect" && terminalCase.signIn === true);

/** The assertion of the sign-in check. */
const SIGN_IN_ASSERTION =
  "[sign-in] `claude auth login` for a claude.ai account at the page's terminal completes against the mock: the code the person pastes back is traded for a token through the page server's relay, and the CLI reads the account with it";

/** The assertions of the terminal effects flow, in the order they run. */
export const ASSERTIONS: readonly string[] = [
  "the first interactive run of the page reaches its prompt",
  ...(SIGNS_IN ? [SIGN_IN_ASSERTION] : []),
  ...CHOSEN.map(assertionOf),
];

/** The code the case hands the CLI's callback, as the sign-in service would. */
const SIGN_IN_CODE = "mock-authorisation-code";

/**
 * Signs in to a claude.ai account with `claude auth login` at the page's terminal, doing the person's part (see `completeSignIn`: the address it prints sends the code to the sign-in service's own page, so the code is pasted back), and checks that it completed: the CLI said so, traded the code for the mock's token and read the account's profile with it.
 */
async function signInAtTerminal(page: Page, mock: MockMessages): Promise<Outcome> {
  await setCredential(page, false, true);
  await openAdvancedOptions(page);
  if ((await page.getAttribute("#exact", "aria-pressed")) !== "true") await page.click("#exact");
  const view = await runAtTerminal(
    page,
    mock,
    {
      flags: "auth login --claudeai",
      env: "CLAUDE_CODE_FULL_SIGN_IN_LINK=1",
      steps: [],
      stopAt: SIGN_IN_PROMPT,
      signIn: { code: SIGN_IN_CODE },
    },
    false,
  );
  await page.click("#exact");
  const traded = view.requests.some(
    (request) =>
      request.form?.["grant_type"] === "authorization_code" &&
      request.form["code"] === SIGN_IN_CODE,
  );
  const read = view.requests.some(
    (request) =>
      request.url.startsWith("/api/oauth/profile") &&
      request.auth.authorization === `Bearer ${SIGNED_IN_TOKEN}`,
  );
  const said = (view.screens["exit"] ?? "").includes("Login successful");

  return {
    name: SIGN_IN_ASSERTION,
    ok: traded && read && said && view.status === "exit 0",
    detail: `status "${view.status}", callback ${view.screens["callback"] ?? "(none)"}, code traded ${String(traded)}, profile read ${String(read)}; screens ${JSON.stringify(view.screens).slice(0, 1200)}`,
  };
}

/** The words of flags under test, as typed. */
function flagText(flags: Readonly<Record<string, string>> | undefined): string {
  return Object.entries(flags ?? {})
    .map(([name, value]) => (value === "" ? name : `${name} ${value}`))
    .join(" ");
}

/** The lines of variables under test, as typed. */
function envText(env: Readonly<Record<string, string>> | undefined): string {
  return Object.entries(env ?? {})
    .map(([name, value]) => `${name}=${value}`)
    .join("\n");
}

/** How much of each text a failed limit case prints around the first place two parts differ. */
const DIFF_CONTEXT = 150;

/** Two parts of two runs, each shown from a little before the first place they differ, compared by UTF-16 unit as `slice` counts. */
function whereTheyDiffer(without: string | undefined, given: string | undefined): string {
  const one = without ?? "(absent)";
  const other = given ?? "(absent)";
  const at = Array.from({ length: one.length }, (_, index) => index).find(
    (index) => one.charCodeAt(index) !== other.charCodeAt(index),
  );
  const from = Math.max(0, (at ?? one.length) - DIFF_CONTEXT);

  return `${one.slice(from, from + 2 * DIFF_CONTEXT)} => ${other.slice(from, from + 2 * DIFF_CONTEXT)}`;
}

/** Two texts for one field, joined with `separator` when both are given. */
function joined(first: string | undefined, second: string, separator: string): string {
  return [first ?? "", second].filter((part) => part !== "").join(separator);
}

/** A made-up key of the shape an Anthropic API key has, for the runs that address the Anthropic API, whose relay the harness points at the shared mock. */
const FIRST_PARTY_KEY = "sk-ant-api03-terminal-probe-key";

/** Sets the credential kind: Claude Code's own sign-in when `signIn`, an API key when `firstParty`, else the gateway, changing it only when it differs. */
async function setCredential(page: Page, firstParty: boolean, signIn: boolean): Promise<void> {
  const kind = signIn ? "signIn" : firstParty ? "apiKey" : "gateway";
  if ((await page.getAttribute("#credential-kind", "data-value")) !== kind) {
    await chooseKind(page, kind);
  }
  if (kind === "apiKey") await page.fill("#credential", FIRST_PARTY_KEY);
}

/** Resets the page and sends one printed message under which the mock makes the tool calls `plan` scripts, then turns the terminal back on. */
async function prepare(page: Page, plan: NonNullable<TerminalConditions["setup"]>): Promise<void> {
  const mock = await startMockMessages({ script: "tools", plan });
  try {
    await page.click("#reset");
    await page.click("#interactive");
    await setCredential(page, false, false);
    await setGateway(page, mock.port);
    await openAdvancedOptions(page);
    await page.fill("#flags", SETUP_PERMISSIONS);
    await page.fill("#env", "");
    await page.fill("#prompt", "prepare");
    await page.click("#run");
    await waitForPage(
      page,
      () =>
        (document.querySelector("#status")?.textContent.trim() ?? "").startsWith("exit ") &&
        (document.querySelector("#output")?.textContent ?? "").includes("scripted-tools-done"),
      "the preparing message to end",
      SCREEN_TIMEOUT_MS,
    );
    assertSetupRan(mock.toolResults());
    await page.click("#interactive");
  } finally {
    await mock.close();
  }
}

/** Makes one interactive run under `conditions`, on a mock of its own when they script tool calls. */
async function runUnder(
  page: Page,
  text: MockMessages,
  conditions: Readonly<TerminalConditions>,
): Promise<TerminalView> {
  const own =
    conditions.plan === undefined && conditions.mock === undefined
      ? undefined
      : await startMockMessages({
          ...conditions.mock,
          ...(conditions.plan === undefined
            ? { script: "text" }
            : { script: "tools", plan: conditions.plan }),
        });
  const mock = own ?? text;
  const mockUrl = `http://127.0.0.1:${String(mock.port)}`;
  if (conditions.setup !== undefined) await prepare(page, conditions.setup);
  await setCredential(page, conditions.firstParty === true, conditions.signIn === true);
  if (conditions.firstParty !== true && conditions.signIn !== true) {
    await setGateway(page, mock.port);
  }
  if (conditions.commands !== undefined) {
    await page.click("#interactive");
    await conditions.commands.reduce(async (earlier, words) => {
      await earlier;
      await runWith(page, mock.port, "", {
        exact: true,
        flags: words.replaceAll("{mockUrl}", mockUrl),
        loaded: true,
      });
    }, Promise.resolve());
    await page.click("#interactive");
  }
  await openAdvancedOptions(page);
  if ((await page.getAttribute("#exact", "aria-pressed")) !== String(conditions.exact === true)) {
    await page.click("#exact");
  }
  const address = `${new URL(page.url()).origin}/gw/${String(mock.port)}`;
  try {
    return await runAtTerminal(
      page,
      mock,
      {
        env: (conditions.env ?? "").replaceAll("{mock}", address).replaceAll("{mockUrl}", mockUrl),
        flags: (conditions.flags ?? "")
          .replaceAll("{mock}", address)
          .replaceAll("{mockUrl}", mockUrl),
        steps: conditions.steps ?? [MESSAGE],
        stopAt: conditions.stopAt,
        heldMs: conditions.heldMs,
        exits: conditions.exits,
        keep: conditions.setup !== undefined,
        stops: conditions.stops,
        signIn: conditions.completeSignIn,
      },
      false,
    );
  } finally {
    await own?.close();
  }
}

/** Runs one case and returns its outcome. */
async function runCase(
  page: Page,
  text: MockMessages,
  terminalCase: Readonly<TerminalCase>,
): Promise<Outcome> {
  const name = assertionOf(terminalCase);
  if (terminalCase.kind === "effect") {
    const view = await runUnder(
      page,
      text,
      // Without the settings the run reaches its prompt, so a screen it would stop at is not waited for; a subcommand in exact mode never reaches one, so it keeps its arguments and its stop.
      WITHOUT
        ? {
            ...(terminalCase.plan === undefined ? {} : { plan: terminalCase.plan }),
            ...(terminalCase.mock === undefined ? {} : { mock: terminalCase.mock }),
            ...(terminalCase.setup === undefined ? {} : { setup: terminalCase.setup }),
            ...(terminalCase.steps === undefined ? {} : { steps: terminalCase.steps }),
            ...(terminalCase.firstParty === undefined
              ? {}
              : { firstParty: terminalCase.firstParty }),
            ...(terminalCase.stops === undefined ? {} : { stops: terminalCase.stops }),
            ...(terminalCase.signIn === undefined ? {} : { signIn: terminalCase.signIn }),
            flags: terminalCase.givenFlags ?? "",
            ...((terminalCase.commandsWithout ?? terminalCase.commands) === undefined
              ? {}
              : { commands: terminalCase.commandsWithout ?? terminalCase.commands }),
            ...(terminalCase.exact === undefined
              ? {}
              : {
                  exact: terminalCase.exact,
                  ...(terminalCase.flags === undefined ? {} : { flags: terminalCase.flags }),
                  ...(terminalCase.stopAt === undefined ? {} : { stopAt: terminalCase.stopAt }),
                  ...(terminalCase.exits === undefined ? {} : { exits: terminalCase.exits }),
                  ...(terminalCase.completeSignIn === undefined
                    ? {}
                    : { completeSignIn: terminalCase.completeSignIn }),
                }),
            env: terminalCase.given ?? "",
          }
        : {
            ...terminalCase,
            env: joined(terminalCase.given, terminalCase.env ?? "", "\n"),
            flags: joined(terminalCase.givenFlags, terminalCase.flags ?? "", " "),
          },
    );
    const shown = terminalCase.shows(view);
    if (WITHOUT) {
      return { name, ok: shown === undefined, detail: shown ?? "nothing shown without it" };
    }

    return {
      name,
      ok: shown !== undefined,
      detail:
        shown ??
        `status "${view.status}"; tool results ${JSON.stringify(view.requests.map((request) => request.result ?? "")).slice(0, 600)}; screens: ${JSON.stringify(view.screens).slice(0, 1500)}`,
    };
  }
  if (terminalCase.kind === "failure") {
    const view = await runUnder(page, text, {
      env: joined(terminalCase.given, envText(terminalCase.env), "\n"),
      flags: flagText(terminalCase.flags),
      ...(terminalCase.heldMs === undefined ? {} : { heldMs: terminalCase.heldMs }),
      ...(terminalCase.stopAt === undefined ? {} : { stopAt: terminalCase.stopAt }),
      ...(terminalCase.exits === undefined ? {} : { exits: terminalCase.exits }),
    });
    const seen = [view.status, ...Object.values(view.screens)].join("\n");
    const ok = terminalCase.shows.test(seen);

    return { name, ok, detail: ok ? `showed ${String(terminalCase.shows)}` : seen.slice(0, 1500) };
  }
  const given = terminalCase.given ?? {};
  const without = terminalFingerprint(await runUnder(page, text, given));
  const withThem = terminalFingerprint(
    await runUnder(page, text, {
      ...given,
      env: joined(given.env, envText(terminalCase.env), "\n"),
      flags: joined(given.flags, flagText(terminalCase.flags), " "),
    }),
  );
  const differ = differences(without, withThem);

  return {
    name,
    ok: differ.length === 0 && without["status"] === "exit 0",
    detail:
      differ.length === 0
        ? `status "${String(without["status"])}", ${String(Object.keys(without).length)} parts identical`
        : `differs on ${differ.map((key) => `${key}: ${whereTheyDiffer(without[key], withThem[key])}`).join(" | ")}`,
  };
}

/**
 * Drives the page's terminal through an interactive run for each case: an effect case shows a setting taking effect, a limit case shows a run with the settings and one without them look and behave the same, and a failure case shows the failure its reason names. A first run passes the first-start dialogs and loads Claude Code.
 * Returns the outcome of each assertion; the caller decides the exit code. The harness is stopped before returning, even after an error.
 */
export async function runTerminalEffects(): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  // The shared mock stands for Anthropic's services, the sign-in service's token endpoint among them, so a sign-in a case completes gets a token.
  const harness = await startHarness({
    mock: [{ script: "text", oauthToken: SIGNED_IN_TOKEN }],
    anthropicUpstreamMock: 0,
  });
  try {
    const [mock] = harness.mocks;
    if (mock === undefined) throw new Error("the harness started no mock");
    const { page } = await harness.launchBrowser();
    await page.waitForSelector("#prompt", { timeout: PAGE_READY_TIMEOUT_MS });
    await setGateway(page, mock.port);
    await page.click("#interactive");
    await recordTerminalOutput(page);
    const warm = await runAtTerminal(page, mock, { steps: [MESSAGE] }, true);
    await assertPrebuiltBundleUsed(page);
    outcomes.push({
      name: ASSERTIONS[0] ?? "",
      ok: warm.status === "exit 0",
      detail: `status "${warm.status}"`,
    });
    if (SIGNS_IN) {
      outcomes.push(
        await signInAtTerminal(page, mock).catch((error: unknown): Outcome => ({
          name: SIGN_IN_ASSERTION,
          ok: false,
          detail: String(error).slice(0, 1500),
        })),
      );
      if ((await page.locator("#stop").count()) > 0) await page.click("#stop");
      await setCredential(page, false, false);
    }
    await CHOSEN.reduce(async (earlier, terminalCase) => {
      await earlier;
      const outcome = await runCase(page, mock, terminalCase).catch((error: unknown): Outcome => ({
        name: assertionOf(terminalCase),
        ok: false,
        detail: String(error).slice(0, 1500),
      }));
      console.log(`CASE ${outcome.ok ? "ok" : "FAIL"} ${outcome.name}`);
      outcomes.push(outcome);
      if (!outcome.ok && (await page.locator("#stop").count()) > 0) await page.click("#stop");
    }, Promise.resolve());
  } finally {
    await harness.close();
  }

  return outcomes;
}
