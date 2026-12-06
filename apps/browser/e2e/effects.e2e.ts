import { readFileSync } from "node:fs";
import path from "node:path";
import type { Page } from "playwright-core";
import { manifestSchema } from "claude-runtime/docs-coverage/coverage.ts";
import { defaultOptions } from "claude-runtime/host/scenario.ts";
import { isSemverInRange } from "claude-runtime/latest/versions.ts";
import {
  assertPrebuiltBundleUsed,
  startHarness,
  type Harness,
} from "../src/testing/browser-harness.ts";
import {
  startMockMessages,
  type MockMessages,
  type RequestSummary,
  type ToolResult,
} from "claude-runtime/testing/mock-server.ts";
import { chooseKind, openAdvancedOptions, textOf, waitForPage, type Outcome } from "./driver.ts";
import { EFFECT_CASES, SCRIPTED_COVERS } from "./effect-cases/all-cases.ts";
import { LONG_CASES } from "./effect-cases/floors.ts";
import { differences, fingerprint } from "./effect-cases/limit-fingerprint.ts";
import { LIMIT_CASES, limitNames, type LimitCase } from "./effect-cases/limits.ts";
import { selection, type Range } from "./effect-cases/slices.ts";
import { withoutCovered } from "./effect-cases/without.ts";
import {
  assertSetupRan,
  RELAYED_HOSTS,
  SETUP_PERMISSIONS,
  SIGN_IN_REFRESH_TOKEN,
  SIGN_IN_SCOPES,
  SIGNED_IN_TOKEN,
  type EffectCase,
  type HostedRun,
  type RunView,
} from "./effect-cases/types.ts";

/** A narrowed run: see `Narrowing` for what `EFFECT_ONLY`, `EFFECT_SLICE`, `LIMIT_SLICE` and `LONG_SLICE` keep. CI runs the suite in parts by the slices; the manifest check runs in every part. */
const ONLY = process.env["EFFECT_ONLY"];
const SELECTED = selection({
  only: ONLY,
  effects: process.env["EFFECT_SLICE"],
  limits: process.env["LIMIT_SLICE"],
  long: process.env["LONG_SLICE"],
});

/** A development aid, `EFFECT_WITHOUT=1`: each case runs without the settings it covers and passes only when it then shows nothing, which proves the case could fail. */
const WITHOUT = process.env["EFFECT_WITHOUT"] === "1";

/** The cases of one list at the positions `range` names, narrowed to those that cover a name containing `EFFECT_ONLY` when it is given. */
function within(cases: readonly EffectCase[], range: Readonly<Range>): readonly EffectCase[] {
  return cases.filter(
    (effect, index) =>
      (ONLY === undefined || effect.covers.some((name) => name.includes(ONLY))) &&
      index >= range.from &&
      index < range.to,
  );
}

/** The cases this run drives: the usual ones, then those that wait on the CLI's floors and timings. */
function chosen(): readonly EffectCase[] {
  return [...within(EFFECT_CASES, SELECTED.effects), ...within(LONG_CASES, SELECTED.long)];
}

/** The limit cases this run drives; a run whose `EFFECT_ONLY` is `limit:<text>` keeps those whose title contains the text, a development aid for working on one case. */
function chosenLimits(): readonly LimitCase[] {
  const part = ONLY?.startsWith("limit:") === true ? ONLY.slice("limit:".length) : "";

  return LIMIT_CASES.filter(
    (limit, index) =>
      index >= SELECTED.limits.from && index < SELECTED.limits.to && limit.title.includes(part),
  );
}

/** The assertion that a limit case's recorded reason still holds. */
function limitName(limit: Readonly<LimitCase>): string {
  return `[limit] ${limit.title}: the run shows nothing of them`;
}

/** The assertions of the effects flow, in the order they run: each case, the limit cases, then the session flags. `--list` prints these; a run that does not reach one reports it failed. */
export const ASSERTIONS: readonly string[] = [
  ...chosen().map((effect) => `[effect:${effect.covers.join("+")}] the run shows it`),
  "the page kept no earlier conversation, or a case that met one passed on its retry",
  ...(ONLY === undefined
    ? ["the manifest marks exactly the names these cases cover as observed"]
    : []),
  ...chosenLimits().map(limitName),
  ...(SELECTED.sessions
    ? [
        "[effect:--continue] a continued run carries the earlier turn in the same session",
        "[effect:--fork-session] a forked continue answers in a new session",
      ]
    : []),
];

const MANIFEST = path.resolve(
  import.meta.dirname,
  "../../../packages/claude-runtime/env-vars-coverage.json",
);

/** How long the page may take to render its first control after it loads. */
const PAGE_READY_TIMEOUT_MS = 30_000;

/** How long a browser is given to close before it is left behind. */
const BROWSER_CLOSE_TIMEOUT_MS = 60_000;

/** How many browsers a group of cases is tried on before a bundle that never loads is reported. */
const BROWSER_ATTEMPTS = 2;

/** How many cases run on one browser before the next group gets a fresh one. */
const CASES_PER_BROWSER = 40;

/** Opens a browser on the page, waits for its first control, runs `use` on it and closes the browser. */
export async function withPage<T>(harness: Harness, use: (page: Page) => Promise<T>): Promise<T> {
  const session = await harness.launchBrowser();
  try {
    await session.page
      .waitForSelector("#prompt", { timeout: PAGE_READY_TIMEOUT_MS })
      .catch(() => undefined);

    return await use(session.page);
  } finally {
    // A browser that no longer answers would hold the whole job at its close, so the close is given a minute.
    await Promise.race([
      session.close(),
      new Promise<void>((resolve) => {
        setTimeout(resolve, BROWSER_CLOSE_TIMEOUT_MS).unref();
      }),
    ]);
  }
}

/** The model requests of the CLI's own turns: the ones that carry tools. */
function turnsOf(requests: readonly RequestSummary[]): readonly RequestSummary[] {
  return requests.filter(
    (request) => request.toolCount > 0 && request.url.startsWith("/v1/messages"),
  );
}

/** The session the output reports, from the first stream line that names one. */
function sessionOf(raw: string): string {
  return /"session_id":"([^"]+)"/u.exec(raw)?.[1] ?? "";
}

/** The time limit the page puts on a run of a case, in minutes: the longest case here, a stalled reply that outlasts a timeout, takes well under one. */
const RUN_LIMIT_MINUTES = 4;
/** How long past the page's own limit the harness waits for the page to say the run ended. */
const RUN_GRACE_MS = 60_000;

/** How long the first run may wait for the Claude Code bundle to load before the browser is given up on and the group of cases starts again on a new one. */
const FIRST_START_TIMEOUT_MS = 840_000;

/** How long a run may take to start once an earlier run has loaded the bundle. */
const LATER_START_TIMEOUT_MS = 180_000;

/** A made-up key of the shape an Anthropic API key has, for the runs that address the Anthropic API, whose relay the harness points at a mock. */
const FIRST_PARTY_KEY = "sk-ant-api03-effects-probe-key";

/** The subscription token a case signs in with: a made-up value of the shape the page takes. */
const MOCK_TOKEN = "sk-ant-oat01-mock-token-for-the-effect-cases";

/** How the page is set for a run beyond its fields of text: exact mode, the page as the run's SDK host, the model field, and the API key or subscription token in place of the gateway. */
interface RunMode {
  readonly exact?: boolean | undefined;
  readonly host?: HostedRun | undefined;
  readonly model?: string | undefined;
  readonly firstParty?: boolean | undefined;
  readonly credential?: "oauthToken" | undefined;
  readonly signIn?: boolean | undefined;
}

/** The credential kind a run mode asks for: Claude Code's own sign-in, the credential it names, an API key for a first-party run, or the gateway. */
function kindOf({ firstParty = false, signIn = false, credential }: Readonly<RunMode>): string {
  if (signIn) return "signIn";

  return credential ?? (firstParty ? "apiKey" : "gateway");
}

/** Sets the exact-mode and SDK host toggles and the credential to what `mode` asks for, changing each only when it differs, so a case leaves the next one the page's defaults unless it asks otherwise. */
async function setMode(page: Page, mode: Readonly<RunMode>): Promise<void> {
  await openAdvancedOptions(page);
  if ((await page.getAttribute("#exact", "aria-pressed")) !== String(mode.exact ?? false)) {
    await page.click("#exact");
  }
  if ((await page.getAttribute("#sdk-host", "aria-pressed")) !== String(mode.host !== undefined)) {
    await page.click("#sdk-host");
  }
  const kind = kindOf(mode);
  if ((await page.getAttribute("#credential-kind", "data-value")) !== kind) {
    await chooseKind(page, kind);
  }
  if (kind === "apiKey" || kind === "oauthToken") {
    await page.fill("#credential", kind === "apiKey" ? FIRST_PARTY_KEY : MOCK_TOKEN);
  }
}

/** How often the harness looks at a hosted run to answer it. */
const HOST_POLL_MS = 500;
/** How long a hosted run may write nothing to standard output before the next message, or the end of its input, is sent anyway: a run whose settings do not make it answer must still end. */
const HOST_QUIET_MS = 90_000;

/** The number of result messages in a run's raw output: one for each message the CLI has answered. */
function resultCount(raw: string): number {
  return raw.split("\n").filter((text) => text.startsWith('{"type":"result"')).length;
}

/** Where the person at a hosted run has got to: the messages still to send, how many have been sent, whether the input has ended, and the output last seen and since when it has not changed. */
interface HostProgress {
  readonly followUps: readonly string[];
  readonly sent: number;
  readonly inputEnded: boolean;
  readonly raw: string;
  readonly quietSince: number;
  /** When the page first showed each permission request, by its id. */
  readonly askedAt: Readonly<Record<string, number>>;
}

/** Acts as the person at a run the page hosts, one look at a time, until the run ends: answers each permission request as `host` says, sends each follow-up once the one before has its result (or the run has been quiet too long), then ends the input unless the case holds it open. */
async function driveHost(
  page: Page,
  host: Readonly<HostedRun>,
  ended: () => boolean,
  progress: Readonly<HostProgress> = {
    followUps: host.followUps ?? [],
    sent: 1,
    inputEnded: false,
    raw: "",
    quietSince: Date.now(),
    askedAt: {},
  },
): Promise<void> {
  if (ended()) return;
  const permissions = host.permissions ?? "allow";
  const request = page.locator("#host [data-request]").first();
  const asked = (await request.count()) > 0 ? await request.getAttribute("data-request") : null;
  const askedAt =
    asked === null || asked in progress.askedAt
      ? progress.askedAt
      : { ...progress.askedAt, [asked]: Date.now() };
  const waited = asked === null ? 0 : Date.now() - (askedAt[asked] ?? Date.now());
  if (permissions !== "none" && asked !== null && waited >= (host.answerAfterMs ?? 0)) {
    await request
      .getByRole("button", { name: permissions === "allow" ? "Allow" : "Deny" })
      .click()
      .catch(() => undefined);
  }
  const raw = await textOf(page, "raw");
  const quietSince = raw === progress.raw ? progress.quietSince : Date.now();
  const answered = resultCount(raw) >= progress.sent || Date.now() - quietSince > HOST_QUIET_MS;
  const [next, ...rest] = progress.followUps;
  let after: HostProgress = { ...progress, raw, quietSince, askedAt };
  if (answered && next !== undefined) {
    await page.fill("#prompt", next);
    await page.click("#run");
    after = { ...after, followUps: rest, sent: progress.sent + 1, quietSince: Date.now() };
  } else if (answered && host.holdInput !== true && !progress.inputEnded) {
    await page.click("#end-input").catch(() => undefined);
    after = { ...after, inputEnded: true };
  }
  await page.waitForTimeout(HOST_POLL_MS);

  return driveHost(page, host, ended, after);
}

/** What the page showed when a run ended. */
interface PageRun {
  readonly status: string;
  readonly raw: string;
  readonly files: string;
}

/** Fills the page's fields, sends `prompt` and waits for the run to end; returns the status, the raw stream and the file tree. */
export async function runWith(
  page: Page,
  port: number,
  prompt: string,
  {
    flags = "",
    env = "",
    minutes = RUN_LIMIT_MINUTES,
    loaded,
    ...mode
  }: Readonly<{ flags?: string; env?: string; minutes?: number; loaded: boolean } & RunMode>,
): Promise<PageRun> {
  await setMode(page, mode);
  if (kindOf(mode) === "gateway") {
    await page.fill("#gateway", String(port));
  }
  await page.fill("#model", mode.model ?? defaultOptions.model);
  await page.fill("#flags", flags);
  await page.fill("#env", env);
  await page.fill("#limit", String(minutes));
  await page.fill("#prompt", prompt);
  const before = await textOf(page, "output");
  await page.click("#run");
  // A run that ends between two polls is never seen running: the run has started once the status reads running, or the transcript has changed and the status is an exit. The first run waits for the Claude Code bundle to load; later runs have it, so a run that has not started soon is stuck.
  await page
    .waitForFunction(
      (earlier) => {
        const status = document.querySelector("#status")?.textContent.trim() ?? "";
        const output = document.querySelector("#output")?.textContent ?? "";

        return status === "running" || (status.startsWith("exit ") && output !== earlier);
      },
      before,
      { timeout: loaded ? LATER_START_TIMEOUT_MS : FIRST_START_TIMEOUT_MS },
    )
    .catch(async (error: unknown) => {
      throw new Error(
        `the run did not start: status "${await textOf(page, "status")}", output "${(await textOf(page, "output")).slice(-300)}", raw "${(await textOf(page, "raw")).slice(-500)}"`,
        { cause: error },
      );
    });
  if (!loaded) await assertPrebuiltBundleUsed(page);
  let over = false;
  const hosting =
    mode.host === undefined ? Promise.resolve() : driveHost(page, mode.host, () => over);
  // A run that never ends is cut off by the page's own time limit, set short here, so one hung case costs minutes, not the job.
  await waitForPage(
    page,
    () => {
      const status = document.querySelector("#status")?.textContent.trim() ?? "";

      return status.startsWith("exit ") || status.startsWith("no exit");
    },
    "the run to end",
    minutes * 60_000 + RUN_GRACE_MS,
  ).finally(() => {
    over = true;
  });
  await hosting;
  const done = {
    status: await textOf(page, "status"),
    files: await textOf(page, "files"),
  };

  return { status: done.status, raw: await textOf(page, "raw"), files: done.files };
}

/** Whether a value a case run resolved to is the view of a run, and not the error it was caught as. */
function isRunView(value: unknown): value is RunView {
  return typeof value === "object" && value !== null && "raw" in value && "requests" in value;
}

/** The text with `{mock}` and `{mockPort}` replaced by the mock's origin and port. */
function withMock(text: string | undefined, port: number): string {
  return (text ?? "")
    .replaceAll("{mockPort}", String(port))
    .replaceAll("{mock}", `http://127.0.0.1:${String(port)}`);
}

/** How long the page's transcript must stay empty after a reset before the conversation is taken to be new. */
const RESET_SETTLE_MS = 3_000;
/** How many times a reset is repeated when a late update from the page's own storage brings the earlier conversation back. */
const RESET_ATTEMPTS = 5;

/** Starts a new conversation and waits until it stays new: the page saves each conversation to its storage and reads changes back, so a save from the run that just ended can arrive after the reset and bring its session id back, which the next run would then try to resume. */
export async function startNewConversation(
  page: Page,
  attemptsLeft = RESET_ATTEMPTS,
): Promise<void> {
  // The page saves the run that just ended and reads the save back; a reset in the middle of that would be undone by the read, so the reset waits for it to finish.
  await page.waitForTimeout(RESET_SETTLE_MS);
  if (attemptsLeft === 0)
    throw new Error("the page kept an earlier conversation after repeated resets");
  await page.click("#reset");
  await page.waitForTimeout(RESET_SETTLE_MS);
  if ((await page.locator("#empty-state").count()) !== 1)
    await startNewConversation(page, attemptsLeft - 1);
}

/** The port of the mock that the page server's Anthropic relays reach: the one the run in progress uses, so a run that addresses the Anthropic API reaches the same mock as a gateway run would. */
const upstream = { current: 0 };

/** Makes a case's `after` run in the conversation the real run left, on a mock of its own, and returns what its tool calls returned. */
async function runAfter(
  page: Page,
  after: NonNullable<EffectCase["after"]>,
  mode: Readonly<RunMode>,
): Promise<readonly ToolResult[]> {
  const mock = await startMockMessages({ script: "tools", plan: after.plan });
  try {
    upstream.current = mock.port;
    await runWith(page, mock.port, "read what the run left", {
      ...mode,
      loaded: true,
      flags: `${SETUP_PERMISSIONS} ${withMock(after.flags, mock.port)}`,
    });

    return mock.toolResults();
  } finally {
    await mock.close();
  }
}

/** Runs one case on the page: the shared text mock, or a mock of its own when the case needs the mock to do more than answer with text. Starts a new conversation first so no earlier session changes the request. A case with a `setup` makes that run first, on its own mock or the case's, without a reset in between, so what it wrote is there when the real run starts. */
async function runCase(
  page: Page,
  text: MockMessages,
  effect: Readonly<EffectCase>,
  loaded: boolean,
): Promise<RunView> {
  await startNewConversation(page);
  const mode = {
    exact: effect.exact,
    host: effect.host,
    model: effect.model,
    firstParty: effect.firstParty,
    credential: effect.credential,
    signIn: effect.signIn,
  };
  if (effect.signedIn === true) {
    const login = await startMockMessages({ script: "text", oauthToken: SIGNED_IN_TOKEN });
    try {
      upstream.current = login.port;
      const run = await runWith(page, login.port, "", {
        exact: true,
        signIn: true,
        loaded,
        flags: "auth login",
        env: `CLAUDE_CODE_OAUTH_REFRESH_TOKEN=${SIGN_IN_REFRESH_TOKEN}\nCLAUDE_CODE_OAUTH_SCOPES=${SIGN_IN_SCOPES}`,
      });
      if (!run.raw.includes("Login successful")) {
        throw new Error(
          `the sign-in before the case did not complete: ${run.status}; output tail ${JSON.stringify(run.raw.slice(-400))}`,
        );
      }
    } finally {
      await login.close();
    }
  }
  const { setup } = effect;
  const own =
    effect.plan === undefined &&
    effect.fault === undefined &&
    effect.inputTokens === undefined &&
    effect.cacheReadTokens === undefined &&
    effect.reply === undefined &&
    effect.bedrockStream === undefined &&
    effect.mcp === undefined &&
    effect.pluginZip === undefined &&
    effect.credential === undefined &&
    effect.oauthToken === undefined &&
    effect.holdPaths === undefined &&
    effect.stallPaths === undefined &&
    effect.features === undefined &&
    setup?.onCaseMock === undefined
      ? undefined
      : await startMockMessages({
          script: effect.plan === undefined ? "text" : "tools",
          ...(effect.plan === undefined ? {} : { plan: effect.plan }),
          ...(effect.fault === undefined ? {} : { fault: effect.fault }),
          ...(effect.inputTokens === undefined ? {} : { inputTokens: effect.inputTokens }),
          ...(effect.cacheReadTokens === undefined
            ? {}
            : { cacheReadTokens: effect.cacheReadTokens }),
          ...(effect.reply === undefined ? {} : { reply: effect.reply }),
          ...(effect.bedrockStream === undefined ? {} : { bedrockStream: effect.bedrockStream }),
          ...(effect.mcp === undefined ? {} : { mcp: effect.mcp }),
          ...(effect.pluginZip === undefined ? {} : { pluginZip: effect.pluginZip }),
          ...(effect.oauthToken === undefined ? {} : { oauthToken: effect.oauthToken }),
          ...(effect.holdPaths === undefined ? {} : { holdPaths: effect.holdPaths }),
          ...(effect.stallPaths === undefined ? {} : { stallPaths: effect.stallPaths }),
          ...(effect.features === undefined ? {} : { features: effect.features }),
        });
  try {
    const mock = own ?? text;
    if (setup !== undefined) {
      const { plan, mcp, onCaseMock } = setup;
      const [flags, env] = [setup.flags, setup.env].map((typed) =>
        typed?.replaceAll("{caseMock}", `http://127.0.0.1:${String(mock.port)}`),
      );
      const prepare =
        onCaseMock === true
          ? mock
          : await startMockMessages({
              script: "tools",
              plan: plan ?? (() => undefined),
              ...(mcp === undefined ? {} : { mcp }),
            });
      try {
        upstream.current = prepare.port;
        // Under Claude Code's own sign-in the run has nothing to sign in with until its setup has written it, so the setup runs on the gateway; and a setup prepares files with one printed prompt, so it is never hosted, whatever the case's own run is.
        await runWith(page, prepare.port, "prepare", {
          ...mode,
          signIn: false,
          host: undefined,
          loaded,
          flags: `${SETUP_PERMISSIONS} ${withMock(flags, prepare.port)}`,
          env: withMock(env, prepare.port),
        });
        if (prepare !== mock) assertSetupRan(prepare.toolResults());
      } finally {
        if (prepare !== mock) await prepare.close();
      }
    }
    upstream.current = mock.port;
    const before = mock.requests.length;
    const run = await runWith(
      page,
      mock.port,
      effect.prompt ?? `probe ${effect.covers.join(" ")}`,
      {
        ...mode,
        flags: withMock(effect.flags, mock.port),
        env: withMock(effect.env, mock.port),
        ...(effect.minutes === undefined ? {} : { minutes: effect.minutes }),
        loaded: loaded || setup !== undefined || effect.signedIn === true,
      },
    );
    const requests = mock.requests.slice(before);
    const afterResults = effect.after === undefined ? [] : await runAfter(page, effect.after, mode);

    return {
      request: turnsOf(requests).at(-1),
      requests,
      raw: run.raw,
      status: run.status,
      toolResults: mock.toolResults(),
      files: run.files,
      afterResults,
    };
  } finally {
    await own?.close();
  }
}

/** The words typed into the flags field for a limit case's flags under test. */
function flagText(flags: Readonly<Record<string, string>>): string {
  return Object.entries(flags)
    .map(([name, value]) => (value === "" ? name : `${name} ${value}`))
    .join(" ");
}

/** The lines typed into the variables field for a limit case's variables under test. */
function envText(env: Readonly<Record<string, string>>): string {
  return Object.entries(env)
    .map(([name, value]) => `${name}=${value}`)
    .join("\n");
}

/** How much of each text a failed limit case prints around the first place two parts differ. */
const DIFF_CONTEXT = 150;

/** Two parts of two runs, each shown from a little before the first character at which they differ. */
function whereTheyDiffer(without: string | undefined, given: string | undefined): string {
  const one = without ?? "(absent)";
  const other = given ?? "(absent)";
  // Compared by UTF-16 unit, as `slice` counts, so a character outside the basic plane does not shift the place found.
  const at = Array.from({ length: one.length }, (_, index) => index).find(
    (index) => one.charCodeAt(index) !== other.charCodeAt(index),
  );
  const from = Math.max(0, (at ?? one.length) - DIFF_CONTEXT);

  return `${one.slice(from, from + 4 * DIFF_CONTEXT)} => ${other.slice(from, from + 4 * DIFF_CONTEXT)}`;
}

/** Two texts for one field, joined with `separator` when both are given. */
function joined(first: string | undefined, second: string, separator: string): string {
  return [first ?? "", second].filter((part) => part !== "").join(separator);
}

/** Runs a limit case under the conditions its reason states: a first run that leaves behind what any run leaves on the page, one without the case's settings and one with them. The outcome fails when the last two showed anything different, when the run without them did not end as the reason says, or when the run with them shows what the reason says it cannot. A case whose reason says the run never reaches a turn makes one run with the settings, which fails the outcome unless it ended having sent no request. */
async function runLimit(
  page: Page,
  text: MockMessages,
  limit: Readonly<LimitCase>,
  loaded: boolean,
): Promise<Outcome> {
  const names = limitNames(limit);
  const given = limit.given ?? {};
  const arm = async (
    settings: Readonly<{ flags: string; env: string }>,
    alreadyLoaded: boolean,
  ): Promise<RunView> =>
    runCase(
      page,
      text,
      {
        ...given,
        covers: names,
        flags: joined(given.flags, settings.flags, " "),
        env: joined(given.env, settings.env, "\n"),
        prompt: given.prompt ?? "probe a recorded limit",
        shows: () => undefined,
      },
      alreadyLoaded,
    );
  const none = { flags: "", env: "" };
  const settings = { flags: flagText(limit.flags ?? {}), env: envText(limit.env ?? {}) };
  if (limit.refused === true) {
    const refused = await arm(settings, loaded);
    const ok = refused.status.startsWith("exit ") && refused.requests.length === 0;
    console.log(`CASE ${ok ? "ok" : "FAIL"} ${limitName(limit)}`);

    return {
      name: limitName(limit),
      ok,
      detail: `status "${refused.status}", ${String(refused.requests.length)} requests; output tail ${JSON.stringify(refused.raw.slice(-300))}`,
    };
  }
  await arm(none, loaded);
  const stream = { stream: limit.stream === true };
  const without = fingerprint(await arm(none, true), stream);
  const givenView = await arm(settings, true);
  const withThem = fingerprint(givenView, stream);
  const differ = differences(without, withThem);
  const status = limit.status ?? "exit 0";
  const contradiction = limit.contradicts?.(givenView);
  const ok =
    differ.length === 0 &&
    without["status"]?.startsWith(status) === true &&
    contradiction === undefined;
  console.log(`CASE ${ok ? "ok" : "FAIL"} ${limitName(limit)}`);

  return {
    name: limitName(limit),
    ok,
    detail: ok
      ? `${String(names.length)} settings, ${String(Object.keys(without).length)} parts of the run identical`
      : `status "${String(without["status"])}" (expected "${status}"); ${contradiction ?? "nothing it cannot show"}; differs on ${differ.map((key) => `${key}: ${whereTheyDiffer(without[key], withThem[key])}`).join(" | ")}`,
  };
}

/**
 * Drives the page with each extra flag and variable of a case and checks what the CLI then asked the model for. A new conversation starts before each case, so one case's session never changes another's request.
 * Returns the outcome of each assertion; the caller decides the exit code. The harness is stopped before returning, even after an error.
 */
export async function runEffects(): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  const harness = await startHarness({
    mock: ["text"],
    anthropicUpstream: () => `http://127.0.0.1:${String(upstream.current)}`,
    relayHosts: RELAYED_HOSTS,
  });
  try {
    const [mock] = harness.mocks;
    if (mock === undefined) throw new Error("the harness started no mock");
    const activeVersion = harness.claudeCode.version;
    const retries: string[] = [];
    const sharedSessions: string[] = [];
    let previousSession = "";

    /** Runs one case on `page`, trying it again once when the page stalls or keeps an earlier conversation, and records its outcome. `loaded` is whether this page has already loaded the bundle. */
    const runOne = async (page: Page, effect: Readonly<EffectCase>, loaded: boolean) => {
      const name = `[effect:${effect.covers.join("+")}] the run shows it`;
      const driven = WITHOUT ? withoutCovered(effect) : effect;
      const view = await runCase(page, mock, driven, loaded)
        .then(async (result) => {
          // A run that failed to resume a session was not meant to resume one: the page kept the earlier conversation. It is tried again once, on a page that has been reloaded and reset.
          if (!isRunView(result) || !result.raw.includes("Failed to resume session")) return result;
          await page.reload();
          await page.waitForSelector("#prompt", { timeout: PAGE_READY_TIMEOUT_MS });

          return runCase(page, mock, driven, false).then((again) => {
            retries.push(`${name}: ${result.raw.slice(-200)}`);

            return again;
          });
        })
        .then(async (result) => {
          // A run that ended in failure having written nothing and asked the model for nothing never reached what the case shows, so it is tried again once; a case that shows an effect always leaves some trace.
          if (
            !isRunView(result) ||
            result.raw !== "" ||
            result.requests.length > 0 ||
            result.status === "exit 0"
          ) {
            return result;
          }
          retries.push(`${name}: ${result.status}, no output`);

          return runCase(page, mock, driven, true);
        })
        .catch((error: unknown) => error);
      if (view instanceof Error || !isRunView(view)) {
        console.log(`CASE FAIL ${name}: ${String(view).slice(0, 200)}`);
        outcomes.push({ name, ok: false, detail: String(view).slice(0, 1500) });

        return;
      }
      const session = sessionOf(view.raw);
      if (session !== "" && session === previousSession) {
        sharedSessions.push(name);
      }
      previousSession = session;
      const shown = effect.shows(view);
      const ok = (shown === undefined) === WITHOUT;
      console.log(`CASE ${ok ? "ok" : "FAIL"} ${name}`);
      outcomes.push({
        name,
        ok,
        detail:
          shown ??
          `status "${view.status}", last request: model ${String(view.request?.body.model)}, ${String(view.requests.length)} requests (${view.requests.map((one) => one.url).join(", ")}), stream tail ${JSON.stringify(view.raw.slice(-700))}`,
      });
    };

    const runnableEffects = chosen().filter((effect) => {
      if (isSemverInRange(activeVersion, effect)) return true;
      const name = `[effect:${effect.covers.join("+")}] the run shows it`;
      const detail = `skipped on Claude Code ${activeVersion} (requires ${effect.since ?? "*"}-${effect.until ?? "*"})`;
      console.log(`CASE ok ${name} (${detail})`);
      outcomes.push({ name, ok: true, detail });

      return false;
    });

    // The cases run in groups, each on a browser of its own, so that no single browser is asked to keep going indefinitely, and a case that signs in first starts a group, because a second `auth login` in one browser never ends; a group is long enough that the load of the Claude Code bundle, which a new browser repeats, stays a small part of the run.
    const groups = runnableEffects.reduce<EffectCase[][]>((all, effect) => {
      const last = all.at(-1);
      if (last === undefined || last.length >= CASES_PER_BROWSER || effect.signedIn === true) {
        all.push([effect]);
      } else last.push(effect);

      return all;
    }, []);
    /** Whether an outcome says the browser itself stalled, not that the case failed: its Claude Code bundle never loaded, or a run never ended although the page's own limit had passed. */
    const stalledOutcome = (outcome: Outcome | undefined): boolean =>
      outcome !== undefined &&
      !outcome.ok &&
      (outcome.detail.includes("the run did not start") ||
        outcome.detail.includes("timed out waiting for the run to end"));

    /** Runs a group on a browser of its own. When the browser stalls, the case it stalled on is dropped and the rest of the group, that case included, starts again on a new browser, up to `BROWSER_ATTEMPTS` times in all; a reload of the same page stalls the same way. Cases that passed before the stall stay. */
    const runGroup = async (group: readonly EffectCase[], attemptsLeft: number): Promise<void> => {
      const stalledAt = await withPage(harness, async (page) =>
        group.reduce<Promise<number | undefined>>(async (previous, effect, index) => {
          const stalled = await previous;
          if (stalled !== undefined) return stalled;
          await runOne(page, effect, index > 0);

          return stalledOutcome(outcomes.at(-1)) ? index : undefined;
        }, Promise.resolve(undefined)),
      );
      if (stalledAt === undefined) return;
      if (attemptsLeft > 1) {
        outcomes.pop();
        await runGroup(group.slice(stalledAt), attemptsLeft - 1);

        return;
      }
      for (const effect of group.slice(stalledAt + 1)) {
        outcomes.push({
          name: `[effect:${effect.covers.join("+")}] the run shows it`,
          ok: false,
          detail:
            "not run: the browser stalled on an earlier case and every attempt on a new browser did too",
        });
      }
    };
    await groups.reduce(async (earlier, group) => {
      await earlier;
      await runGroup(group, BROWSER_ATTEMPTS);
    }, Promise.resolve());

    const runnableLimits = chosenLimits().filter((limit) => {
      if (isSemverInRange(activeVersion, limit)) return true;
      const detail = `skipped on Claude Code ${activeVersion} (requires ${limit.since ?? "*"}-${limit.until ?? "*"})`;
      console.log(`CASE ok ${limitName(limit)} (${detail})`);
      outcomes.push({ name: limitName(limit), ok: true, detail });

      return false;
    });
    if (runnableLimits.length > 0) {
      await withPage(harness, async (page) => {
        await runnableLimits.reduce(async (earlier, limit, index) => {
          await earlier;
          outcomes.push(await runLimit(page, mock, limit, index > 0));
        }, Promise.resolve());
      });
    }

    outcomes.push({
      name: "the page kept no earlier conversation, or a case that met one passed on its retry",
      ok: true,
      detail: `${retries.length === 0 ? "no retries" : retries.join(" | ")}; cases that ran in the session of the case before them: ${sharedSessions.length === 0 ? "none" : sharedSessions.join(", ")}`,
    });
    if (ONLY !== undefined) return outcomes;

    const manifest = manifestSchema.parse(JSON.parse(readFileSync(MANIFEST, "utf8")));
    const observed = new Set(
      [...Object.entries(manifest.envVars), ...Object.entries(manifest.flags)].flatMap(
        ([name, entry]) => ("evidence" in entry && entry.evidence === "observed" ? [name] : []),
      ),
    );
    const covered = new Set(
      [...EFFECT_CASES, ...LONG_CASES].flatMap((effect) => effect.covers).concat(SCRIPTED_COVERS),
    );
    const mismatch = [
      ...[...observed].filter((name) => !covered.has(name)),
      ...[...covered].filter((name) => !observed.has(name)),
    ];
    outcomes.push({
      name: "the manifest marks exactly the names these cases cover as observed",
      ok: mismatch.length === 0,
      detail:
        mismatch.length === 0
          ? `${String(observed.size)} names`
          : `differs: ${mismatch.join(", ")}`,
    });

    if (!SELECTED.sessions) return outcomes;

    await withPage(harness, async (page) => {
      await startNewConversation(page);
      const first = await runWith(page, mock.port, "first of the continued pair", {
        loaded: false,
      });
      const continued = await runWith(page, mock.port, "second of the continued pair", {
        flags: "--continue",
        loaded: true,
      });
      const second = turnsOf(mock.requests).at(-1);
      outcomes.push({
        name: "[effect:--continue] a continued run carries the earlier turn in the same session",
        ok:
          continued.status === "exit 0" &&
          sessionOf(first.raw) !== "" &&
          sessionOf(continued.raw) === sessionOf(first.raw) &&
          (second?.messageCount ?? 0) > 1,
        detail: `status "${continued.status}", sessions ${sessionOf(first.raw)} then ${sessionOf(continued.raw)}, messages ${String(second?.messageCount)}, first tail ${JSON.stringify(first.raw.slice(-300))}, continued tail ${JSON.stringify(continued.raw.slice(-300))}`,
      });
      const forked = await runWith(page, mock.port, "third, forked", {
        flags: "--continue --fork-session",
        loaded: true,
      });
      outcomes.push({
        name: "[effect:--fork-session] a forked continue answers in a new session",
        ok:
          forked.status === "exit 0" &&
          sessionOf(forked.raw) !== "" &&
          sessionOf(forked.raw) !== sessionOf(continued.raw),
        detail: `status "${forked.status}", sessions ${sessionOf(continued.raw)} then ${sessionOf(forked.raw)}`,
      });
    });
  } finally {
    await harness.close();
  }

  return outcomes;
}
