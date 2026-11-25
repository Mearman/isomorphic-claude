import { setTimeout as sleep } from "node:timers/promises";
import type { Page } from "playwright-core";
import { assertPrebuiltBundleUsed, startHarness } from "../src/testing/browser-harness.ts";
import { POLL_MS, setGateway, textOf, waitForPage, type Outcome } from "./driver.ts";
import { TERMINAL_COVERS } from "./terminal-covers.ts";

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
/** What the mock model answers with. */
const REPLY = "scripted-reply-ok";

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

/** The main prompt's footer, which no dialog has. */
const PROMPT_FOOTER = /shift\+tab to cycle|\? for shortcuts|for agents/u;

/** The assertions of the terminal flow, in the order they run. */
export const ASSERTIONS: readonly string[] = [
  "an interactive run draws Claude Code's first-start screen in the page's terminal",
  "keys typed at the terminal pass the first-start dialogs and reach the main prompt",
  "typed text is shown in the prompt",
  "Enter sends the message to the model and its reply is drawn",
  ...Object.keys(TERMINAL_COVERS).map((name) => `[effect:${name}] the status panel shows it`),
  "/exit ends the run with status exit 0",
  "the page raised no errors",
];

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
 * Starts an interactive run from the page, on the Claude Platform on Google Cloud route with the mock as its model, and drives it through the page's terminal as a person would: the first-start dialogs, a message, the status panel and `/exit`.
 * Returns the outcome of each assertion; the caller decides the exit code. The harness is stopped before returning, even after an error.
 */
export async function runTerminal(): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  const check = (index: number, ok: boolean, detail: string): void => {
    outcomes.push({ name: ASSERTIONS[index] ?? "", ok, detail });
  };
  const harness = await startHarness({ mock: ["text"] });
  try {
    const [mock] = harness.mocks;
    if (mock === undefined) throw new Error("the harness started no mock");
    const { page, errors } = await harness.launchBrowser();
    await page.waitForSelector("#prompt", { timeout: PAGE_READY_TIMEOUT_MS });
    await setGateway(page, mock.port);
    const origin = new URL(page.url()).origin;
    await page.fill(
      "#env",
      [
        "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD=1",
        "CLAUDE_CODE_SKIP_ANTHROPIC_GOOGLE_CLOUD_AUTH=1",
        `ANTHROPIC_GOOGLE_CLOUD_BASE_URL=${origin}/gw/${String(mock.port)}`,
        ...Object.entries(TERMINAL_COVERS).map(([name, value]) => `${name}=${value}`),
      ].join("\n"),
    );
    await page.fill("#prompt", "");
    await page.click("#interactive");
    await page.click("#run");
    await page.waitForSelector("#terminal .xterm-rows", { timeout: FIRST_SCREEN_TIMEOUT_MS });
    const first = await waitForScreen(
      page,
      /Welcome to Claude Code|Choose the text style/u,
      FIRST_SCREEN_TIMEOUT_MS,
    );
    await assertPrebuiltBundleUsed(page);
    check(0, true, `${String(first.trim().split("\n").length)} lines drawn`);

    await page.focus("#terminal .xterm-helper-textarea");
    const answered = await passDialogs(page);
    check(1, answered.length > 0, `answered ${answered.join(", ")}`);

    await page.keyboard.type(MESSAGE);
    await waitForScreen(page, new RegExp(MESSAGE, "u"));
    check(2, true, MESSAGE);
    const before = mock.requests.length;
    await press(page, ["Enter"]);
    await waitForScreen(page, new RegExp(REPLY, "u"));
    const sent = mock.requests
      .slice(before)
      .filter(({ messageText }) => messageText.includes(MESSAGE));
    check(3, sent.length > 0, `${String(sent.length)} request(s) carried the message`);

    await page.keyboard.type("/status");
    await waitForScreen(page, /Show version, account, model/u);
    await press(page, ["Enter"]);
    const panel = await waitForScreen(page, /API provider/u);
    for (const [index, [name, value]] of Object.entries(TERMINAL_COVERS).entries()) {
      check(4 + index, panel.includes(value), `${name}: ${panel.includes(value) ? value : panel}`);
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
    check(ASSERTIONS.length - 2, status === "exit 0", `status "${status}"`);
    check(
      ASSERTIONS.length - 1,
      errors.length === 0,
      errors.length === 0 ? "none" : errors.join(" | ").slice(0, 600),
    );
  } finally {
    await harness.close();
  }

  return outcomes;
}
