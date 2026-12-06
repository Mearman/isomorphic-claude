import { setTimeout as sleep } from "node:timers/promises";
import type { Page } from "playwright-core";
import type { MockMessages } from "claude-runtime/testing/mock-server.ts";
import { assertPrebuiltBundleUsed, startHarness } from "../src/testing/browser-harness.ts";
import {
  chooseKind,
  finished,
  openAdvancedOptions,
  type Outcome,
  POLL_MS,
  sendAndFinish,
  setGateway,
  textOf,
  waitForPage,
} from "./driver.ts";
import { SYNC_SETTINGS, TERMINAL_COVERS } from "./terminal-covers.ts";

/** How long the page may take to render its first control. */
const PAGE_READY_TIMEOUT_MS = 30_000;
/** How long the first screen may take: the page loads Claude Code before the run starts. */
const FIRST_SCREEN_TIMEOUT_MS = 900_000;
/** How long a later screen may take. */
const SCREEN_TIMEOUT_MS = 120_000;
/** How long a dialog is given to take a key before the next is sent. */
const KEY_PAUSE_MS = 500;

/** The text the person types as a message. */
const MESSAGE = "hello from the page";
/** The message of the second interactive run. */
const SECOND_MESSAGE = "second message at the terminal";
/** What the mock model answers with. */
const REPLY = "scripted-reply-ok";
/** The printed message sent after the interactive run, which continues its conversation. */
const NEXT_MESSAGE = "and a printed message to follow";
/** The printed message of the new conversation that the second interactive run resumes. */
const PRINTED_MESSAGE = "a printed message before the terminal";

/** A dialog the CLI shows before its prompt on a first start, and the keys that accept it. */
interface Dialog {
  readonly shows: RegExp;
  readonly keys: readonly string[];
}

/** The first-start dialogs, each answered once; the trust and key dialogs open on the refusal, so the answer is one step from it. */
const DIALOGS: readonly Dialog[] = [
  { shows: /Choose the text style/u, keys: ["Enter"] },
  { shows: /Press Enter to continue/u, keys: ["Enter"] },
  { shows: /use this API key/u, keys: ["ArrowUp", "Enter"] },
  { shows: /trust this folder/u, keys: ["ArrowDown", "Enter"] },
];

/** The first dialog of a first start, which the CLI draws once its connectivity check has passed. */
const THEME_PICKER = "Choose the text style";

/** The main prompt's footer, which no dialog has. */
const PROMPT_FOOTER = /shift\+tab to cycle|\? for shortcuts|for agents/u;

/** A made-up secret of the shape a key or a token has. */
const MADE_UP_SECRET = "e2e-first-start-secret-0123456789abcdefghij";

/** The credentials the page offers, each of which a first interactive run is tried with. */
const CREDENTIALS = ["gateway", "apiKey", "oauthToken"] as const;

/** The addresses the CLI's connectivity check asks, by the path each arrives with at the mock that stands for Anthropic's services. */
const CHECKED_PATHS: readonly string[] = ["/api/hello", "/v1/oauth/hello"];

/** What the CLI draws when its connectivity check fails. */
const UNREACHABLE = /Unable to connect to Anthropic services/u;

/** The assertion of a first interactive run on one credential. */
const firstStart = (kind: string): string =>
  `[first-start] a first interactive run on ${kind} passes the connectivity check and reaches the theme picker`;

/** The assertions of the terminal flow, in the order they run. */
export const ASSERTIONS: readonly string[] = [
  ...CREDENTIALS.map(firstStart),
  "an interactive run draws Claude Code's first-start screen in the page's terminal",
  "keys typed at the terminal pass the first-start dialogs and reach the main prompt",
  "typed text is shown in the prompt",
  "Enter sends the message to the model and its reply is drawn",
  ...Object.keys(TERMINAL_COVERS).map((name) => `[effect:${name}] the status panel shows it`),
  "/exit ends the run with status exit 0",
  "with the terminal off, the transcript shows the interactive run's message and reply",
  "the next printed message continues the interactive run's conversation",
  "an interactive run after a printed message resumes its conversation",
  "[limit] CLAUDE_CODE_SYNC_SKILLS and its wait timeout: an interactive run asks for nothing but the model",
  "with the terminal off, the transcript shows each message of the resumed conversation once",
  "the page raised no errors",
];

/** Where the assertions of the run that is driven to its end start in the list: after the first-start ones. */
const AFTER_FIRST_STARTS = CREDENTIALS.length;

/** The place of an assertion counted from the end of the list: the ones after the status panel's, whose number is the covered names'. */
const FROM_END = {
  exit: 7,
  transcript: 6,
  continued: 5,
  resumed: 4,
  syncLimit: 3,
  once: 2,
  errors: 1,
} as const;

/** The text of the terminal's screen. */
async function screenOf(page: Page): Promise<string> {
  return (await page.innerText("#terminal .xterm-rows")).replaceAll(" ", " ");
}

/** Waits until the screen matches `shows` and returns it; the error of a wait that ends without it carries the screen. */
async function waitForScreen(page: Page, shows: Readonly<RegExp>, timeoutMs = SCREEN_TIMEOUT_MS) {
  const poll = async (left: number): Promise<string> => {
    const screen = await screenOf(page);
    if (shows.test(screen)) return screen;
    if (left <= 0) {
      throw new Error(
        `the terminal never showed /${shows.source}/; status "${await textOf(page, "status")}", screen:\n${screen}`,
      );
    }
    await sleep(POLL_MS);

    return poll(left - POLL_MS);
  };

  return poll(timeoutMs);
}

/** Presses keys one at a time, leaving the program time to take each. */
async function press(page: Page, keys: readonly string[]): Promise<void> {
  await keys.reduce(async (earlier, key) => {
    await earlier;
    await page.keyboard.press(key);
    await sleep(KEY_PAUSE_MS);
  }, Promise.resolve());
}

/** Answers whichever first-start dialog is shown, until the main prompt is; returns the dialogs it answered. */
async function passDialogs(page: Page, left: readonly Dialog[] = DIALOGS): Promise<string[]> {
  const waiting = new RegExp(
    [...left.map(({ shows }) => shows.source), PROMPT_FOOTER.source].join("|"),
    "u",
  );
  const screen = await waitForScreen(page, waiting);
  const dialog = left.find(({ shows }) => shows.test(screen));
  if (dialog === undefined) return [];
  await sleep(KEY_PAUSE_MS);
  await press(page, dialog.keys);

  return [
    String(dialog.shows),
    ...(await passDialogs(
      page,
      left.filter((other) => other !== dialog),
    )),
  ];
}

/**
 * On a page that has not completed Claude Code's first start, starts an interactive run on each credential and stops it at the first screen past the connectivity check, checking that the screen is the theme picker and that the check was made, not skipped. Leaves the page reset, with the run not yet onboarded.
 */
async function firstStarts(
  page: Page,
  mock: Pick<MockMessages, "requests">,
  check: (index: number, ok: boolean, detail: string) => void,
): Promise<void> {
  await CREDENTIALS.reduce(async (earlier, kind, index) => {
    await earlier;
    await chooseKind(page, kind);
    if (kind !== "gateway") await page.fill("#credential", MADE_UP_SECRET);
    const before = mock.requests.length;
    await page.click("#run");
    await page.waitForSelector("#terminal .xterm-rows", { timeout: FIRST_SCREEN_TIMEOUT_MS });
    const screen = await waitForScreen(
      page,
      new RegExp(`${THEME_PICKER}|${UNREACHABLE.source}`, "u"),
      FIRST_SCREEN_TIMEOUT_MS,
    );
    if (index === 0) await assertPrebuiltBundleUsed(page);
    const asked = mock.requests.slice(before).map(({ url }) => url);
    const unasked = CHECKED_PATHS.filter((path) => !asked.includes(path));
    check(
      index,
      screen.includes(THEME_PICKER) && unasked.length === 0,
      screen.includes(THEME_PICKER)
        ? `theme picker drawn; the check ${unasked.length === 0 ? "asked both addresses" : `did not ask ${unasked.join(", ")}`}`
        : screen.trim(),
    );
    // A run that failed its check has ended on its own and has no control to stop it.
    if ((await page.locator("#stop").count()) > 0) await page.click("#stop");
    await page.click("#reset");
  }, Promise.resolve());
}

/**
 * Starts an interactive run from the page, after the first starts on each credential, on the Claude Platform on Google Cloud route with the mock as its model, and drives it through the page's terminal as a person would: the first-start dialogs, a message, the status panel and `/exit`.
 * Returns the outcome of each assertion; the caller decides the exit code. The harness is stopped before returning, even after an error.
 */
export async function runTerminal(): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  const check = (index: number, ok: boolean, detail: string): void => {
    outcomes.push({ name: ASSERTIONS[index] ?? "", ok, detail });
  };
  const harness = await startHarness({ mock: ["text"], anthropicUpstreamMock: 0 });
  try {
    const [mock] = harness.mocks;
    if (mock === undefined) throw new Error("the harness started no mock");
    const { page, errors } = await harness.launchBrowser();
    await page.waitForSelector("#prompt", { timeout: PAGE_READY_TIMEOUT_MS });
    await setGateway(page, mock.port);
    await page.fill("#prompt", "");
    await page.click("#interactive");
    await firstStarts(page, mock, check);
    await chooseKind(page, "gateway");
    const origin = new URL(page.url()).origin;
    await openAdvancedOptions(page);
    await page.fill(
      "#env",
      [
        "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD=1",
        "CLAUDE_CODE_SKIP_ANTHROPIC_GOOGLE_CLOUD_AUTH=1",
        `ANTHROPIC_GOOGLE_CLOUD_BASE_URL=${origin}/gw/${String(mock.port)}`,
        ...Object.entries(TERMINAL_COVERS).map(([name, value]) => `${name}=${value}`),
      ].join("\n"),
    );
    await page.click("#run");
    await page.waitForSelector("#terminal .xterm-rows", { timeout: SCREEN_TIMEOUT_MS });
    const first = await waitForScreen(
      page,
      /Welcome to Claude Code|Choose the text style/u,
      SCREEN_TIMEOUT_MS,
    );
    check(AFTER_FIRST_STARTS, true, `${String(first.trim().split("\n").length)} lines drawn`);

    await page.focus("#terminal .xterm-helper-textarea");
    const answered = await passDialogs(page);
    check(AFTER_FIRST_STARTS + 1, answered.length > 0, `answered ${answered.join(", ")}`);

    await page.keyboard.type(MESSAGE);
    await waitForScreen(page, new RegExp(MESSAGE, "u"));
    check(AFTER_FIRST_STARTS + 2, true, MESSAGE);
    const before = mock.requests.length;
    await press(page, ["Enter"]);
    await waitForScreen(page, new RegExp(REPLY, "u"));
    const sent = mock.requests
      .slice(before)
      .filter(({ messageText }) => messageText.includes(MESSAGE));
    check(
      AFTER_FIRST_STARTS + 3,
      sent.length > 0,
      `${String(sent.length)} request(s) carried the message`,
    );

    await page.keyboard.type("/status");
    await waitForScreen(page, /Show version, account, model/u);
    await press(page, ["Enter"]);
    const panel = await waitForScreen(page, /API provider/u);
    for (const [index, [name, value]] of Object.entries(TERMINAL_COVERS).entries()) {
      check(
        AFTER_FIRST_STARTS + 4 + index,
        panel.includes(value),
        `${name}: ${panel.includes(value) ? value : panel}`,
      );
    }
    await press(page, ["Escape"]);
    await waitForScreen(page, PROMPT_FOOTER);
    await page.keyboard.type("/exit");
    await sleep(KEY_PAUSE_MS);
    await press(page, ["Enter"]);
    await waitForPage(
      page,
      () => (document.querySelector("#status")?.textContent.trim() ?? "").startsWith("exit "),
      "the interactive run to exit",
      SCREEN_TIMEOUT_MS,
    );
    const status = await textOf(page, "status");
    check(ASSERTIONS.length - FROM_END.exit, status === "exit 0", `status "${status}"`);

    // A printed message on the gateway, then an interactive run in the same page with the skills sync asked for.
    await page.click("#interactive");
    await openAdvancedOptions(page);
    await page.fill("#env", "");
    const shown = await textOf(page, "output");
    check(
      ASSERTIONS.length - FROM_END.transcript,
      shown.includes(MESSAGE) && shown.includes(REPLY),
      `transcript ${JSON.stringify(shown.slice(0, 300))}`,
    );
    const beforeNext = mock.requests.length;
    await page.fill("#prompt", NEXT_MESSAGE);
    await page.click("#run");
    // The status still shows the interactive run's exit until this run starts.
    await waitForPage(
      page,
      () => document.querySelector("#status")?.textContent.trim() === "running",
      "the next printed message to start",
      SCREEN_TIMEOUT_MS,
    );
    await finished(page);
    const continuing = mock.requests
      .slice(beforeNext)
      .filter(({ messageText }) => messageText.includes(NEXT_MESSAGE));
    check(
      ASSERTIONS.length - FROM_END.continued,
      continuing.some(({ messageText }) => messageText.includes(MESSAGE)),
      `${String(continuing.length)} request(s) carried the next message; ${String(continuing.filter(({ messageText }) => messageText.includes(MESSAGE)).length)} also the interactive one`,
    );
    await page.click("#reset");
    await sendAndFinish(page, PRINTED_MESSAGE);
    const outside: string[] = [];
    page.context().on("request", (request) => {
      if (!/^(?:http:\/\/127\.0\.0\.1|blob:|data:)/u.test(request.url()))
        outside.push(request.url());
    });
    const earlier = mock.requests.length;
    await openAdvancedOptions(page);
    await page.fill(
      "#env",
      Object.entries(SYNC_SETTINGS)
        .map(([name, value]) => `${name}=${value}`)
        .join("\n"),
    );
    await page.click("#interactive");
    // No time limit: the run ends only when it is told to.
    await page.fill("#limit", "");
    await page.click("#run");
    await page.waitForSelector("#terminal .xterm-rows", { timeout: SCREEN_TIMEOUT_MS });
    await waitForScreen(
      page,
      new RegExp(
        `${PROMPT_FOOTER.source}|trust this folder|use this API key|Choose the text style`,
        "u",
      ),
    );
    await page.focus("#terminal .xterm-helper-textarea");
    await passDialogs(page);
    await page.keyboard.type(SECOND_MESSAGE);
    await waitForScreen(page, new RegExp(SECOND_MESSAGE, "u"));
    const beforeSecond = mock.requests.length;
    await press(page, ["Enter"]);
    // The resumed conversation already shows the printed message's reply, so this message's own is the second.
    await waitForScreen(page, new RegExp(`${REPLY}[\\s\\S]*${REPLY}`, "u"));
    const resumed = mock.requests
      .slice(beforeSecond)
      .filter(({ messageText }) => messageText.includes(SECOND_MESSAGE));
    const earlierTurn = resumed.filter(({ messageText }) => messageText.includes(PRINTED_MESSAGE));
    check(
      ASSERTIONS.length - FROM_END.resumed,
      earlierTurn.length > 0,
      `${String(resumed.length)} request(s) carried the terminal's message; ${String(earlierTurn.length)} also the printed one`,
    );
    const other = mock.requests
      .slice(earlier)
      .map(({ method, url }) => `${method} ${url}`)
      .filter((asked) => !/^(?:POST \/v1\/messages|HEAD \/api\/hello)/u.test(asked));
    check(
      ASSERTIONS.length - FROM_END.syncLimit,
      other.length === 0 && outside.length === 0,
      other.length === 0 && outside.length === 0
        ? `${String(mock.requests.length - earlier)} request(s), all for the model`
        : `also asked: ${[...other, ...outside].join(", ")}`,
    );
    await page.click("#stop");
    await page.click("#interactive");
    const conversation = await textOf(page, "output");
    const times = [PRINTED_MESSAGE, SECOND_MESSAGE].map(
      (message) => conversation.split(message).length - 1,
    );
    check(
      ASSERTIONS.length - FROM_END.once,
      times.every((count) => count === 1),
      `shown ${times.join(" and ")} time(s): ${JSON.stringify(conversation.slice(0, 600))}`,
    );
    check(
      ASSERTIONS.length - FROM_END.errors,
      errors.length === 0,
      errors.length === 0 ? "none" : errors.join(" | ").slice(0, 600),
    );
  } finally {
    await harness.close();
  }

  return outcomes;
}
