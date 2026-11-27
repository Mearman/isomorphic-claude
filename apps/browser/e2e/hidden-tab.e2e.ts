import { spawn } from "node:child_process";
import process from "node:process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright-core";
import { startHarness, withClaudeCode } from "../src/testing/browser-harness.ts";
import type { Outcome } from "./driver.ts";

/** The assertions of the hidden tab flow, in order. `--list` prints these; a run that does not reach one reports it failed. */
export const ASSERTIONS: readonly string[] = [
  "[hidden-tab-keeps-running] opening another tab in the window hides the first tab, whose run is still going",
  "[hidden-tab-keeps-running] the run of the hidden tab ends with exit 0 while the tab is still hidden",
  "[hidden-tab-keeps-running] the tab, shown again, holds the reply of its run",
];

/** How long the mock holds back the run's reply, the time the first tab spends hidden. */
const HOLD_MS = 30_000;

/** How long past the hold the hidden tab's run may take to end. */
const SLACK_MS = 120_000;

/** The port Chrome listens on for the debugging protocol. */
const DEBUG_PORT = 9333;

/** How long Chrome may take to answer on its debugging port. */
const START_MS = 60_000;

/** The polling interval of every wait. */
const POLL_MS = 250;

/** The target a debugging endpoint lists. */
interface Target {
  readonly id: string;
  readonly type: string;
  readonly url: string;
  readonly webSocketDebuggerUrl: string;
}

/** Whether a value is a target as the debugging endpoint lists it. */
function isTarget(value: unknown): value is Target {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof Reflect.get(value, "id") === "string" &&
    typeof Reflect.get(value, "type") === "string" &&
    typeof Reflect.get(value, "url") === "string" &&
    typeof Reflect.get(value, "webSocketDebuggerUrl") === "string"
  );
}

/** Everything a debugging endpoint lists, read as it comes. */
async function targets(): Promise<readonly Target[]> {
  const listed: unknown = await (
    await fetch(`http://127.0.0.1:${String(DEBUG_PORT)}/json/list`)
  ).json();

  return Array.isArray(listed) ? listed.filter(isTarget) : [];
}

/** Sends one debugging protocol command over a new connection to `url` and returns its result. */
async function send(
  url: string,
  method: string,
  params: Readonly<Record<string, unknown>>,
): Promise<unknown> {
  const socket = new WebSocket(url);
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => {
      resolve();
    });
    socket.addEventListener("error", () => {
      reject(new Error(`could not connect to ${url}`));
    });
  });

  return new Promise<unknown>((resolve) => {
    socket.addEventListener("message", (event) => {
      const reply: unknown = JSON.parse(String(event.data));
      if (typeof reply !== "object" || reply === null || Reflect.get(reply, "id") !== 1) return;
      socket.close();
      resolve(Reflect.get(reply, "result"));
    });
    socket.send(JSON.stringify({ id: 1, method, params }));
  });
}

/** The value of a script run in a page, read over the debugging protocol alone, with no driver attached to the page. */
async function read(target: Readonly<Target>, expression: string): Promise<string> {
  const result = await send(target.webSocketDebuggerUrl, "Runtime.evaluate", {
    expression,
    returnByValue: true,
  });
  const value: unknown =
    typeof result === "object" && result !== null
      ? Reflect.get(Reflect.get(result, "result") ?? {}, "value")
      : undefined;

  return typeof value === "string" ? value : String(value);
}

/**
 * Drives a real Chrome on a display (a virtual one under `xvfb-run`): a tab sends a message whose reply is held back, the driver lets go of the page, another tab is opened in the same window, which hides the first, and the first tab must still finish its run. The driver is let go of first because it forces the pages it drives to read as visible.
 */
export async function runHiddenTab(): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  const check = (name: string, ok: boolean, detail: string): void => {
    outcomes.push({ name, ok, detail });
  };
  const harness = await startHarness({
    mock: [{ script: "text", delayFirstReplyMs: HOLD_MS }],
  });
  const profile = mkdtempSync(path.join(tmpdir(), "hidden-tab-"));
  const chrome = spawn(
    chromium.executablePath(),
    [
      "--no-sandbox",
      "--no-first-run",
      "--no-default-browser-check",
      `--remote-debugging-port=${String(DEBUG_PORT)}`,
      `--user-data-dir=${profile}`,
      `${harness.pageUrl}${withClaudeCode("?session=hidden", harness.claudeCode)}`,
    ],
    { stdio: "ignore", detached: true },
  );
  try {
    const [slow] = harness.mocks;
    if (slow === undefined) throw new Error("the harness started no mock");
    const waitFor = async (
      what: string,
      ready: () => Promise<boolean>,
      timeoutMs: number,
    ): Promise<void> => {
      if (await ready().catch(() => false)) return;
      if (timeoutMs <= 0) throw new Error(`timed out waiting for ${what}`);
      await sleep(POLL_MS);

      return waitFor(what, ready, timeoutMs - POLL_MS);
    };
    await waitFor("Chrome's debugging port", async () => (await targets()).length > 0, START_MS);
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${String(DEBUG_PORT)}`);
    const context = browser.contexts()[0];
    if (context === undefined) throw new Error("Chrome has no browser context");
    await harness.seedBundleCache(context);
    const page = context.pages()[0];
    if (page === undefined) throw new Error("Chrome has no page");
    // The page read its bundle cache when it opened, before the seed: it reads it again.
    await page.reload();
    await page.waitForSelector("#prompt");
    await page.fill("#gateway", String(slow.port));
    await page.fill("#prompt", "message of the hidden tab");
    await page.click("#run");
    await page
      .waitForFunction(
        () => document.querySelector("#status")?.textContent.trim() === "running",
        null,
        { timeout: SLACK_MS },
      )
      .catch(async (error: unknown) => {
        const shown = await page.evaluate(
          () =>
            `status "${document.querySelector("#status")?.textContent.trim() ?? ""}", source "${document.querySelector("#source")?.textContent.trim() ?? ""}", output "${(document.querySelector("#output")?.textContent ?? "").slice(0, 300)}"`,
        );
        throw new Error(`the run did not start: ${shown}`, { cause: error });
      });
    await browser.close();
    const first = (await targets()).find((target) => target.type === "page");
    if (first === undefined) throw new Error("the first tab is gone");
    const version: unknown = await (
      await fetch(`http://127.0.0.1:${String(DEBUG_PORT)}/json/version`)
    ).json();
    const browserSocket: unknown =
      typeof version === "object" && version !== null
        ? Reflect.get(version, "webSocketDebuggerUrl")
        : undefined;
    if (typeof browserSocket !== "string") throw new Error("Chrome gave no browser endpoint");
    await send(browserSocket, "Target.createTarget", {
      url: `${harness.pageUrl}?session=front`,
      newWindow: false,
    });
    await sleep(POLL_MS * 4);
    const startedAt = Date.now();
    const visibility = await read(first, "document.visibilityState");
    const status = await read(first, "document.querySelector('#status')?.textContent.trim() ?? ''");
    check(
      "[hidden-tab-keeps-running] opening another tab in the window hides the first tab, whose run is still going",
      visibility === "hidden" && status === "running",
      `visibility "${visibility}", status "${status}"`,
    );
    await waitFor(
      "the hidden tab's run to end",
      async () =>
        (await read(first, "document.querySelector('#status')?.textContent.trim() ?? ''")) ===
        "exit 0",
      HOLD_MS + SLACK_MS,
    ).catch(() => undefined);
    const ended = await read(first, "document.querySelector('#status')?.textContent.trim() ?? ''");
    const stillHidden = await read(first, "document.visibilityState");
    check(
      "[hidden-tab-keeps-running] the run of the hidden tab ends with exit 0 while the tab is still hidden",
      ended === "exit 0" && stillHidden === "hidden",
      `status "${ended}", visibility "${stillHidden}", after ${String(Date.now() - startedAt)} ms for a hold of ${String(HOLD_MS)} ms`,
    );
    await send(first.webSocketDebuggerUrl, "Page.bringToFront", {});
    const output = await read(first, "document.querySelector('#output')?.textContent ?? ''");
    check(
      "[hidden-tab-keeps-running] the tab, shown again, holds the reply of its run",
      output.includes("message of the hidden tab") && output.includes("scripted-reply-ok"),
      `output ${JSON.stringify(output.slice(0, 160))}`,
    );
  } finally {
    // Chrome writes its profile until it has exited: the directory goes once it has.
    const exited = new Promise<void>((resolve) => {
      chrome.once("exit", () => {
        resolve();
      });
    });
    // The whole group: Chrome starts helper processes of its own.
    if (chrome.pid !== undefined) process.kill(-chrome.pid);
    await exited;
    // Chrome's helper processes can still be writing for a moment after it has gone.
    rmSync(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 });
    await harness.close();
  }

  return outcomes;
}
