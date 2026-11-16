import { setTimeout as sleep } from "node:timers/promises";
import type { Page } from "playwright-core";

/** What one assertion found: its name from the script's `ASSERTIONS`, whether it held and what was seen. */
export interface Outcome {
  name: string;
  ok: boolean;
  detail: string;
}

/** How long a run may take from Send to its final status, with a loaded host in mind. */
export const RUN_TIMEOUT_MS = 180_000;
/** How long the page may take to show `running` after Send. */
export const STARTED_TIMEOUT_MS = 30_000;
/** How often a condition is polled. */
export const POLL_MS = 100;

/** The trimmed text of the element with `id`. */
export async function textOf(page: Page, id: string): Promise<string> {
  return ((await page.textContent(`#${id}`)) ?? "").trim();
}

/** Resolves once `condition` holds, or rejects with `what` after `timeoutMs`. */
export async function until(
  condition: () => boolean,
  what: string,
  timeoutMs: number,
): Promise<void> {
  if (condition()) return;
  if (timeoutMs <= 0) throw new Error(`timed out waiting for ${what}`);
  await sleep(POLL_MS);

  return until(condition, what, timeoutMs - POLL_MS);
}

/** What the page showed when a run ended. */
export interface Finished {
  status: string;
  output: string;
  files: string;
  /** The source line, which is empty when latest mode is off. */
  source: string;
}

/** Waits until the page's status is the exit of a process, then reads what the page shows. */
export async function finished(page: Page): Promise<Finished> {
  await page.waitForFunction(
    () => (document.querySelector("#status")?.textContent.trim() ?? "").startsWith("exit "),
    null,
    { timeout: RUN_TIMEOUT_MS },
  );

  return {
    status: await textOf(page, "status"),
    output: await textOf(page, "output"),
    files: await textOf(page, "files"),
    source: (await page.locator("#source").count()) === 0 ? "" : await textOf(page, "source"),
  };
}

/** Turns Latest on and points the page at a registry and a gateway, ready to send. */
export async function enableLatest(
  page: Page,
  registry: string,
  gatewayPort: number,
): Promise<void> {
  await page.click("#latest");
  await page.fill("#registry", registry);
  await page.fill("#gateway", String(gatewayPort));
}

/** Sends `prompt` and waits for the final status of the run it starts. */
export async function sendAndFinish(page: Page, prompt: string): Promise<Finished> {
  await page.fill("#prompt", prompt);
  await page.click("#run");

  return finished(page);
}
