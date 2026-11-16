import { setTimeout as sleep } from "node:timers/promises";
import type { Page } from "playwright-core";
import { call } from "../src/testing/http-client.ts";
import { startHarness } from "../src/testing/browser-harness.ts";
import type { MockMessages } from "../src/testing/mock-server.ts";

/** What one assertion found: its name from `ASSERTIONS`, whether it held and what was seen. */
export interface Outcome {
  name: string;
  ok: boolean;
  detail: string;
}

/** The ids the page must carry for a script to drive it. */
const CONTROL_IDS = ["prompt", "gateway", "effort", "run", "status", "output", "files"] as const;

/** How the Stop test ends a run. */
const STOP_WAYS = ["button", "escape"] as const;

/** The assertions of the chat flow, in the order they run. `--list` prints these; a run that does not reach one reports it failed. */
export const ASSERTIONS: readonly string[] = [
  "the page has every control the scripts drive",
  "the page is cross-origin isolated",
  "Stop is hidden while idle",
  "a plain reply comes back through the page: status exit 0 and the scripted text",
  "the file tree lists /work/a.txt with its alpha line",
  "a second message resumes the conversation: its request carries the first turn",
  "the proxy refuses port 80",
  "the proxy forwards an allowed loopback port",
  "the scripted tool turns end with status exit 0 and the scripted text",
  "the file tree shows the edited line and /work/b.txt after the tool turns",
  "Run is usable again after a run",
  ...STOP_WAYS.flatMap((how) => [
    `${how}: Stop shows and Send is disabled while the reply is held`,
    `${how}: the status is stopped`,
    `${how}: Send is usable again and Stop is hidden`,
    `${how}: the transcript says stopped`,
  ]),
  "both stopped messages stay in the transcript",
  "the page raised no errors",
];

/** How long a run may take from Send to its final status, with a loaded host in mind. */
const RUN_TIMEOUT_MS = 180_000;
/** How long the page may take to show `running` after Send. */
const STARTED_TIMEOUT_MS = 30_000;
/** How long a mock holds back its reply in the Stop test: longer than the test, so only Stop ends the run. */
const HOLD_REPLY_MS = 600_000;
/** How long the CLI may take to boot and send its first request. */
const BOOT_TIMEOUT_MS = 120_000;
/** How often a condition on the mock is polled. */
const POLL_MS = 100;

/** What the page showed when a run ended. */
interface Finished {
  status: string;
  output: string;
  files: string;
}

/** The trimmed text of the element with `id`. */
async function textOf(page: Page, id: string): Promise<string> {
  return ((await page.textContent(`#${id}`)) ?? "").trim();
}

/** Resolves once `condition` holds, or rejects with `what` after `timeoutMs`. */
async function until(condition: () => boolean, what: string, timeoutMs: number): Promise<void> {
  if (condition()) return;
  if (timeoutMs <= 0) throw new Error(`timed out waiting for ${what}`);
  await sleep(POLL_MS);

  return until(condition, what, timeoutMs - POLL_MS);
}

/** Points the page at the mock on `port`, sends `prompt` and waits until the page shows it running. */
async function send(page: Page, port: number, prompt: string): Promise<void> {
  await page.fill("#gateway", String(port));
  await page.fill("#prompt", prompt);
  await page.click("#run");
  await page.waitForFunction(
    () => document.querySelector("#status")?.textContent.trim() === "running",
    null,
    { timeout: STARTED_TIMEOUT_MS },
  );
}

/** Sends `prompt` to the mock on `port` and waits for the CLI's final status. */
async function run(page: Page, port: number, prompt: string): Promise<Finished> {
  await send(page, port, prompt);
  await page.waitForFunction(
    () => (document.querySelector("#status")?.textContent.trim() ?? "").startsWith("exit "),
    null,
    { timeout: RUN_TIMEOUT_MS },
  );

  return {
    status: await textOf(page, "status"),
    output: await textOf(page, "output"),
    files: await textOf(page, "files"),
  };
}

/** The Messages requests of a mock that carry tools: the CLI's own turns, not a title or token count. */
function turnsOf(mock: MockMessages): MockMessages["requests"] {
  return mock.requests.filter(
    (request) => request.toolCount > 0 && request.url.startsWith("/v1/messages"),
  );
}

/** What `stopRun` needs: the page, the mock that holds the reply, how to stop and where to record. */
interface StopRun {
  page: Page;
  held: MockMessages;
  how: (typeof STOP_WAYS)[number];
  check: (name: string, ok: boolean, detail: string) => void;
}

/** Sends a message whose reply the mock holds, ends the run by the given way and checks the page afterwards. */
async function stopRun({ page, held, how, check }: StopRun): Promise<void> {
  await send(page, held.port, `hold the reply ${how}`);
  // The CLI has booted and is waiting on the held reply once its request has reached the mock.
  await until(() => turnsOf(held).length > 0, "the held request", BOOT_TIMEOUT_MS).catch(
    async (error: unknown) => {
      const status = await textOf(page, "status");
      const shown = (await textOf(page, "output")).slice(-300);
      const seen = held.requests.map((request) => request.url).join(", ");
      throw new Error(
        `${how}: ${String(error)}; page status "${status}", mock saw [${seen}], output ${JSON.stringify(shown)}`,
      );
    },
  );
  check(
    `${how}: Stop shows and Send is disabled while the reply is held`,
    (await page.locator("#stop").isVisible()) && (await page.locator("#run").isDisabled()),
    "#stop, #run",
  );
  if (how === "button") await page.click("#stop");
  else await page.keyboard.press("Escape");
  const status = await textOf(page, "status");
  check(`${how}: the status is stopped`, status === "stopped", `status "${status}"`);
  check(
    `${how}: Send is usable again and Stop is hidden`,
    (await page.locator("#run").isEnabled()) && (await page.locator("#stop").isHidden()),
    "#run, #stop",
  );
  const output = await textOf(page, "output");
  check(
    `${how}: the transcript says stopped`,
    output.includes(`hold the reply ${how}`) && output.includes("stopped"),
    JSON.stringify(output.slice(-80)),
  );
}

/**
 * Drives the chat page through a plain reply, a resumed second message, scripted tool turns, the proxy and the Stop control, in a real browser, against the shim bundle in `dist`.
 * Returns the outcome of each assertion; the caller decides the exit code. The harness is stopped before returning, even after an error.
 */
export async function runChat(): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  const check = (name: string, ok: boolean, detail: string): void => {
    outcomes.push({ name, ok, detail });
  };
  const harness = await startHarness({
    mock: [
      "text",
      "tools",
      { script: "text", delayFirstReplyMs: HOLD_REPLY_MS },
      { script: "text", delayFirstReplyMs: HOLD_REPLY_MS },
    ],
  });
  try {
    const [text, tools, heldByButton, heldByEscape] = harness.mocks;
    if (
      text === undefined ||
      tools === undefined ||
      heldByButton === undefined ||
      heldByEscape === undefined
    ) {
      throw new Error("the harness started fewer mocks than asked");
    }
    const { page, errors } = await harness.launchBrowser();
    const missingIds = (
      await Promise.all(
        CONTROL_IDS.map(async (id) => ({ id, count: await page.locator(`#${id}`).count() })),
      )
    )
      .filter(({ count }) => count !== 1)
      .map(({ id }) => id);
    check(
      "the page has every control the scripts drive",
      missingIds.length === 0,
      missingIds.length === 0 ? "all present" : `missing ${missingIds.join(", ")}`,
    );
    check(
      "the page is cross-origin isolated",
      await page.evaluate(() => crossOriginIsolated),
      "crossOriginIsolated",
    );
    check("Stop is hidden while idle", await page.locator("#stop").isHidden(), "#stop");

    const plain = await run(page, text.port, "say hi");
    check(
      "a plain reply comes back through the page: status exit 0 and the scripted text",
      plain.status === "exit 0" && plain.output.includes("scripted-reply-ok"),
      `status "${plain.status}", output ${JSON.stringify(plain.output.slice(0, 80))}`,
    );
    check(
      "the file tree lists /work/a.txt with its alpha line",
      plain.files.includes("/work/a.txt") && plain.files.includes("alpha line"),
      JSON.stringify(plain.files.slice(0, 120)),
    );

    const first = turnsOf(text).at(-1);
    const second = await run(page, text.port, "and again");
    const resumed = turnsOf(text).at(-1);
    check(
      "a second message resumes the conversation: its request carries the first turn",
      second.status === "exit 0" &&
        first !== undefined &&
        resumed !== undefined &&
        resumed !== first &&
        resumed.messageCount > first.messageCount &&
        resumed.shape.includes("scripted-reply-ok"),
      `messages ${String(first?.messageCount)} then ${String(resumed?.messageCount)}; last: ${resumed?.shape ?? "none"}`,
    );

    check(
      "the proxy refuses port 80",
      (await call({ port: harness.port, path: "/gw/80/v1/messages" })).status === 403,
      "GET /gw/80/v1/messages",
    );
    const forwarded = (
      await call({
        port: harness.port,
        path: `/gw/${String(text.port)}/v1/messages/count_tokens`,
        method: "POST",
        body: "{}",
      })
    ).status;
    check(
      "the proxy forwards an allowed loopback port",
      forwarded === 200,
      `POST /gw/${String(text.port)}/v1/messages/count_tokens answered ${String(forwarded)}`,
    );

    await page.click("#reset");
    const toolTurns = await run(page, tools.port, "run the scripted tools");
    check(
      "the scripted tool turns end with status exit 0 and the scripted text",
      toolTurns.status === "exit 0" && toolTurns.output.includes("scripted-tools-done"),
      `status "${toolTurns.status}", output ${JSON.stringify(toolTurns.output.slice(0, 80))}`,
    );
    check(
      "the file tree shows the edited line and /work/b.txt after the tool turns",
      toolTurns.files.includes("omega line") && toolTurns.files.includes("/work/b.txt"),
      JSON.stringify(toolTurns.files.slice(0, 160)),
    );
    check("Run is usable again after a run", await page.locator("#run").isEnabled(), "#run");

    await page.click("#reset");
    await stopRun({ page, held: heldByButton, how: "button", check });
    await stopRun({ page, held: heldByEscape, how: "escape", check });
    const transcript = await textOf(page, "output");
    const stoppedMarks = transcript.split("stopped").length - 1;
    check(
      "both stopped messages stay in the transcript",
      stoppedMarks === 2 && STOP_WAYS.every((how) => transcript.includes(`hold the reply ${how}`)),
      `${String(stoppedMarks)} stopped marks`,
    );
    check(
      "the page raised no errors",
      errors.length === 0,
      errors.length === 0 ? "none" : errors.join(" | ").slice(0, 400),
    );
  } finally {
    await harness.close();
  }

  return outcomes;
}
