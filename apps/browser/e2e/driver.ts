import { setTimeout as sleep } from "node:timers/promises";
import type { Page } from "playwright-core";

/** What one assertion found: its name from the script's `ASSERTIONS`, whether it held and what was seen. */
export interface Outcome {
  name: string;
  ok: boolean;
  detail: string;
}

/** How long a run may take from Send to its final status, with a loaded host in mind. The first message of a page also loads Claude Code. */
export const RUN_TIMEOUT_MS = 1_200_000;
/** How long the page may take to show `running` after Send: the first message of a page load first loads Claude Code, which downloads it, builds it with the shims and smoke tests it. */
export const STARTED_TIMEOUT_MS = 900_000;
/** How often a condition is polled. */
export const POLL_MS = 100;

/** Minimal Playwright `Page` surface used to inspect status and wait on a page. */
export interface DriverPage {
  readonly waitForFunction: (
    pageFunction: () => boolean,
    arg: null,
    options: Readonly<{ timeout: number }>,
  ) => Promise<unknown>;
  readonly textContent: (selector: string) => Promise<string | null>;
  readonly locator: (selector: string) => { readonly count: () => Promise<number> };
}

/** The trimmed text of the element with `id`. */
export async function textOf(page: Readonly<DriverPage>, id: string): Promise<string> {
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

/** What the page shows while a wait is pending, for the error of a wait that times out: the status line, the start of the output and the source line. */
async function describePage(page: Readonly<DriverPage>): Promise<string> {
  const read = async (id: string): Promise<string> =>
    (await page.locator(`#${id}`).count()) === 0 ? "(absent)" : await textOf(page, id);
  const MAX_OUTPUT_CHARS = 2_000;

  return `status "${await read("status")}", source "${await read("source")}", output "${(await read("output")).slice(0, MAX_OUTPUT_CHARS)}"`;
}

/** Rejects with the error of `waiting`, followed by what each of `pages`, by name, shows: a tab that waits on another's load names only its own wait. */
export async function namingTabs<T>(
  waiting: Readonly<Promise<T>>,
  pages: ReadonlyMap<string, Readonly<DriverPage>>,
): Promise<T> {
  return waiting.catch(async (error: unknown) => {
    const shown = await Promise.all(
      Array.from(pages, async ([name, page]) => `${name}: ${await describePage(page)}`),
    );
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}; every tab showed ${shown.join("; ")}`,
      { cause: error },
    );
  });
}

/** Waits until `condition` holds in the page. A timeout rejects with `what` and what the page was showing, so a hang names the stage it stopped at. */
export async function waitForPage(
  page: Readonly<DriverPage>,
  condition: () => boolean,
  what: string,
  timeoutMs: number,
): Promise<void> {
  try {
    await page.waitForFunction(condition, null, { timeout: timeoutMs });
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new Error(
        `timed out waiting for ${what}; the page showed ${await describePage(page)}`,
        {
          cause: error,
        },
      );
    }
    throw error;
  }
}

/** What the page showed when a run ended. */
export interface Finished {
  status: string;
  output: string;
  files: string;
  /** The source line, which is empty before a version has loaded. */
  source: string;
}

/** Waits until the page's status is the end of a process, then reads what the page shows. A run that ended without an exit, as one whose worker failed does, throws at once with what the page showed: its status never changes again. */
export async function finished(page: Readonly<DriverPage>): Promise<Finished> {
  await waitForPage(
    page,
    () => /^(?:no )?exit\b/u.test(document.querySelector("#status")?.textContent.trim() ?? ""),
    "the run to exit",
    RUN_TIMEOUT_MS,
  );
  const status = await textOf(page, "status");
  if (!status.startsWith("exit ")) {
    throw new Error(`the run ended without an exit; the page showed ${await describePage(page)}`);
  }

  return {
    status,
    output: await textOf(page, "output"),
    files: await textOf(page, "files"),
    source: (await page.locator("#source").count()) === 0 ? "" : await textOf(page, "source"),
  };
}

/** Expands the collapsible Advanced options panel if it is currently collapsed. */
export async function openAdvancedOptions(page: Page): Promise<void> {
  const trigger = page.locator("#toggle-advanced");
  if ((await trigger.getAttribute("aria-expanded")) !== "true") {
    await trigger.click();
  }
}

/** Points the page at the gateway port a mock listens on, ready to send. */
export async function setGateway(page: Page, gatewayPort: number): Promise<void> {
  await page.fill("#gateway", String(gatewayPort));
}

/** Picks an auth kind from the credential control's list. */
export async function chooseKind(page: Page, kind: string): Promise<void> {
  await page.click("#credential-kind");
  await page.locator(`[role="option"][data-value="${kind}"]`).click();
}

/** Waits until the page says the chosen Claude Code could not be loaded, then reads that status. */
export async function failedToLoad(page: Page): Promise<string> {
  await waitForPage(
    page,
    () =>
      (document.querySelector("#status")?.textContent.trim() ?? "").startsWith(
        "could not load Claude Code",
      ),
    "the load to fail",
    STARTED_TIMEOUT_MS,
  );

  return textOf(page, "status");
}

/** Sends `prompt` and waits for the final status of the run it starts. */
export async function sendAndFinish(page: Page, prompt: string): Promise<Finished> {
  await page.fill("#prompt", prompt);
  await page.click("#run");

  return finished(page);
}
