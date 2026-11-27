import type { Page } from "playwright-core";
import { startHarness } from "../src/testing/browser-harness.ts";
import { finished, type Outcome, STARTED_TIMEOUT_MS, textOf, waitForPage } from "./driver.ts";

/** The tags the gate looks for in the assertion names. */
const TAGS = {
  beside: "[sessions-in-one-tab]",
  parked: "[parked-session-keeps-running]",
  apart: "[sessions-share-nothing]",
} as const;

/** The assertions of the sessions flow, in order. `--list` prints these; a run that does not reach one reports it failed. */
export const ASSERTIONS: readonly string[] = [
  `${TAGS.beside} a second session starts in the same tab while the first is running, and the first still reads running`,
  `${TAGS.beside} the second session finishes its run with exit 0 while the first is still running`,
  `${TAGS.parked} the first session finishes its run with exit 0 while another session is shown`,
  `${TAGS.apart} each session's transcript holds its own message and not the other's`,
  `${TAGS.beside} a third session starts beside the other two and finishes its run with exit 0, and all three are listed`,
  "the pages raised no errors",
];

/** How long the first session's mock holds back its reply, so the second session starts and ends meanwhile. */
const FIRST_REPLY_DELAY_MS = 20_000;

/** How long a session may take to show a state. */
const STATE_TIMEOUT_MS = 120_000;

/** Fills the page's fields for the mock on `port`, sends `prompt` and waits for the run to start. */
async function send(page: Page, port: number, prompt: string): Promise<void> {
  await page.fill("#gateway", String(port));
  await page.fill("#prompt", prompt);
  await page.click("#run");
  await waitForPage(
    page,
    () => document.querySelector("#status")?.textContent.trim() === "running",
    "the run to start",
    STARTED_TIMEOUT_MS,
  );
}

/** The text of the switcher: one `name · status` for each session. */
async function listed(page: Page): Promise<string> {
  return textOf(page, "sessions");
}

/**
 * Drives the built page in one tab with two sessions: the first sends a message whose reply is held back, the second starts beside it and runs to its end, then the first is read after it finished while parked.
 */
export async function runSessions(): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  const check = (name: string, ok: boolean, detail: string): void => {
    outcomes.push({ name, ok, detail });
  };
  const harness = await startHarness({
    mock: [{ script: "text", delayFirstReplyMs: FIRST_REPLY_DELAY_MS }, "text", "text"],
  });
  try {
    const [slow, quick, third] = harness.mocks;
    if (slow === undefined || quick === undefined || third === undefined) {
      throw new Error("the harness started no mocks");
    }
    const tab = await harness.launchBrowser("?session=one");
    const { page } = tab;
    await send(page, slow.port, "message of the first session");
    await page.click("#new-session");
    await page.waitForFunction(
      () => document.querySelectorAll("#sessions button").length >= 3,
      null,
      {
        timeout: STATE_TIMEOUT_MS,
      },
    );
    const whileFirstRuns = await listed(page);
    check(
      `${TAGS.beside} a second session starts in the same tab while the first is running, and the first still reads running`,
      whileFirstRuns.includes("one · running"),
      `switcher: ${JSON.stringify(whileFirstRuns)}`,
    );
    await send(page, quick.port, "message of the second session");
    const second = (await finished(page)).status;
    const afterSecond = await listed(page);
    check(
      `${TAGS.beside} the second session finishes its run with exit 0 while the first is still running`,
      second === "exit 0" && afterSecond.includes("one · running"),
      `second "${second}", switcher: ${JSON.stringify(afterSecond)}`,
    );
    await waitForPage(
      page,
      () =>
        document
          .querySelector("#sessions button[data-session='one']")
          ?.textContent.includes("exit 0") === true,
      "the first session to finish while parked",
      STATE_TIMEOUT_MS,
    ).catch(() => undefined);
    const parked = await listed(page);
    check(
      `${TAGS.parked} the first session finishes its run with exit 0 while another session is shown`,
      parked.includes("one · exit 0"),
      `switcher: ${JSON.stringify(parked)}`,
    );
    const secondTranscript = await textOf(page, "output");
    await page.click("#sessions button[data-session='one']");
    await page.waitForFunction(
      () =>
        document.querySelector("#output")?.textContent.includes("message of the first session") ===
        true,
      null,
      { timeout: STATE_TIMEOUT_MS },
    );
    const firstTranscript = await textOf(page, "output");
    check(
      `${TAGS.apart} each session's transcript holds its own message and not the other's`,
      secondTranscript.includes("message of the second session") &&
        !secondTranscript.includes("message of the first session") &&
        firstTranscript.includes("message of the first session") &&
        !firstTranscript.includes("message of the second session"),
      `second: ${JSON.stringify(secondTranscript.slice(0, 160))}; first: ${JSON.stringify(firstTranscript.slice(0, 160))}`,
    );
    await page.click("#new-session");
    await page.waitForFunction(
      () => document.querySelectorAll("#sessions button").length >= 4,
      null,
      { timeout: STATE_TIMEOUT_MS },
    );
    await send(page, third.port, "message of the third session");
    const thirdStatus = (await finished(page)).status;
    const all = await listed(page);
    const entries = await page.locator("#sessions button[data-session]").count();
    check(
      `${TAGS.beside} a third session starts beside the other two and finishes its run with exit 0, and all three are listed`,
      thirdStatus === "exit 0" && entries === 3,
      `third "${thirdStatus}", ${String(entries)} sessions listed: ${JSON.stringify(all)}`,
    );
    check("the pages raised no errors", tab.errors.length === 0, tab.errors.join("; "));
  } finally {
    await harness.close();
  }

  return outcomes;
}
