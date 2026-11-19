import { readFileSync } from "node:fs";
import path from "node:path";
import type { Page } from "playwright-core";
import { manifestSchema } from "claude-runtime/docs-coverage/coverage.ts";
import { startHarness } from "../src/testing/browser-harness.ts";
import type { MockMessages, RequestSummary } from "claude-runtime/testing/mock-server.ts";
import { finished, STARTED_TIMEOUT_MS, textOf, type Outcome } from "./driver.ts";

/** A flag or variable the page passes to the CLI, and what the model's request shows when the CLI acted on it. */
export interface EffectCase {
  /** The manifest names this case shows taking effect. */
  readonly covers: readonly string[];
  /** The extra flags typed into the page. */
  readonly flags?: string;
  /** The extra environment variables typed into the page, one `NAME=value` per line. */
  readonly env?: string;
  /** Whether the request the CLI made for its turn shows the effect, and what it showed. */
  readonly shows: (request: Readonly<RequestSummary>) => string | undefined;
}

/** The text of the request's header, when it has one. */
function header(request: Readonly<RequestSummary>, name: string): string {
  return request.headers[name] ?? "";
}

/** The cases that show one flag or variable acting through the model's request. Each runs one message through the page, so the page's own fields are what carry the flag or variable to the CLI. */
export const EFFECT_CASES: readonly EffectCase[] = [
  {
    covers: ["--model"],
    flags: "--model probe-model-flag",
    shows: (request) => (request.body.model === "probe-model-flag" ? "model" : undefined),
  },
  {
    covers: ["CLAUDE_CODE_MAX_OUTPUT_TOKENS"],
    env: "CLAUDE_CODE_MAX_OUTPUT_TOKENS=1234",
    shows: (request) => (request.body.maxTokens === 1234 ? "max_tokens 1234" : undefined),
  },
  {
    covers: ["ANTHROPIC_CUSTOM_HEADERS"],
    env: "ANTHROPIC_CUSTOM_HEADERS=X-Probe: from-env",
    shows: (request) => (header(request, "x-probe") === "from-env" ? "x-probe header" : undefined),
  },
  {
    covers: ["--append-system-prompt"],
    flags: "--append-system-prompt PROBE-APPENDED-TEXT",
    shows: (request) =>
      request.body.system.includes("PROBE-APPENDED-TEXT") ? "system includes it" : undefined,
  },
  {
    covers: ["--system-prompt"],
    flags: "--system-prompt PROBE-REPLACEMENT-TEXT",
    shows: (request) =>
      request.body.system.includes("PROBE-REPLACEMENT-TEXT") ? "system includes it" : undefined,
  },
  {
    covers: ["--disallowedTools"],
    flags: "--disallowedTools Bash",
    shows: (request) =>
      request.toolNames.length > 0 && !request.toolNames.includes("Bash")
        ? "Bash not offered"
        : undefined,
  },
  {
    covers: ["--tools"],
    flags: "--tools Read,Grep",
    shows: (request) =>
      request.toolNames
        .filter((name) => name !== "DeferredToolPlaceholder")
        .sort()
        .join(",") === "Grep,Read"
        ? "only Read and Grep offered"
        : undefined,
  },
  {
    covers: ["ANTHROPIC_BETAS"],
    env: "ANTHROPIC_BETAS=probe-beta-env",
    shows: (request) =>
      header(request, "anthropic-beta").includes("probe-beta-env") ? "anthropic-beta" : undefined,
  },
];

/** Flags that were observed not to take effect, each with the request evidence that the run ignored it, which is what the manifest's reason for them rests on: when the CLI starts honouring one, its case fails and the manifest entry is reclassified. */
export const IGNORED_CASES: readonly EffectCase[] = [
  {
    covers: ["--betas"],
    flags: "--betas files-api-2025-04-14",
    shows: (request) =>
      header(request, "anthropic-beta") !== "" &&
      !header(request, "anthropic-beta").includes("files-api-2025-04-14")
        ? "the beta was not sent"
        : undefined,
  },
];

/** The assertions of the effects flow, in the order they run: each case, then the session flags. `--list` prints these; a run that does not reach one reports it failed. */
export const ASSERTIONS: readonly string[] = [
  ...[...EFFECT_CASES, ...IGNORED_CASES].map(
    (effect) => `[effect:${effect.covers.join("+")}] the model's request shows it`,
  ),
  "the manifest marks exactly the names these cases cover as observed",
  "[effect:--continue] a continued run carries the earlier turn in the same session",
  "[effect:--fork-session] a forked continue answers in a new session",
];

const MANIFEST = path.resolve(
  import.meta.dirname,
  "../../../packages/claude-runtime/env-vars-coverage.json",
);

/** How long the page may take to render its first control after it loads. */
const PAGE_READY_TIMEOUT_MS = 30_000;

/** The model requests of the CLI's own turns: the ones that carry tools. */
function turnsOf(mock: MockMessages): readonly RequestSummary[] {
  return mock.requests.filter(
    (request) => request.toolCount > 0 && request.url.startsWith("/v1/messages"),
  );
}

/** The session the output reports, from the first stream line that names one. */
function sessionOf(raw: string): string {
  return /"session_id":"([^"]+)"/u.exec(raw)?.[1] ?? "";
}

/** Fills the page's fields, sends `prompt` and waits for the run to end; returns the status and the raw stream. */
async function runWith(
  page: Page,
  port: number,
  prompt: string,
  { flags = "", env = "" }: Readonly<{ flags?: string; env?: string }>,
): Promise<{ status: string; raw: string }> {
  await page.fill("#gateway", String(port));
  await page.fill("#flags", flags);
  await page.fill("#env", env);
  await page.fill("#prompt", prompt);
  await page.click("#run");
  await page.waitForFunction(
    () => document.querySelector("#status")?.textContent.trim() === "running",
    null,
    { timeout: STARTED_TIMEOUT_MS },
  );
  const done = await finished(page);

  return { status: done.status, raw: await textOf(page, "raw") };
}

/**
 * Drives the page with each extra flag and variable of a case and checks what the CLI then asked the model for. A new conversation starts before each case, so one case's session never changes another's request.
 * Returns the outcome of each assertion; the caller decides the exit code. The harness is stopped before returning, even after an error.
 */
export async function runEffects(): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  const harness = await startHarness({ mock: ["text"] });
  try {
    const [mock] = harness.mocks;
    if (mock === undefined) throw new Error("the harness started no mock");
    const { page } = await harness.launchBrowser();
    await page
      .waitForSelector("#prompt", { timeout: PAGE_READY_TIMEOUT_MS })
      .catch(() => undefined);

    // One page runs the cases one after another, since each is a message in the same browser tab.
    await [...EFFECT_CASES, ...IGNORED_CASES].reduce(async (previous, effect) => {
      await previous;
      const before = turnsOf(mock).length;
      if ((await page.locator("#reset").count()) > 0) await page.click("#reset");
      const { status } = await runWith(page, mock.port, `probe ${effect.covers.join(" ")}`, effect);
      const request = turnsOf(mock).at(-1);
      const shown =
        turnsOf(mock).length > before && request !== undefined ? effect.shows(request) : undefined;
      outcomes.push({
        name: `[effect:${effect.covers.join("+")}] the model's request shows it`,
        ok: shown !== undefined,
        detail:
          shown ??
          `status "${status}", ${String(turnsOf(mock).length - before)} new turns, last: model ${String(request?.body.model)}, tools ${JSON.stringify(request?.toolNames)}, anthropic-beta ${JSON.stringify(request?.headers["anthropic-beta"])}`,
      });
    }, Promise.resolve());

    const manifest = manifestSchema.parse(JSON.parse(readFileSync(MANIFEST, "utf8")));
    const observed = new Set(
      [...Object.entries(manifest.envVars), ...Object.entries(manifest.flags)].flatMap(
        ([name, entry]) => ("evidence" in entry && entry.evidence === "observed" ? [name] : []),
      ),
    );
    const covered = new Set(
      EFFECT_CASES.flatMap((effect) => effect.covers).concat(["--continue", "--fork-session"]),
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

    if ((await page.locator("#reset").count()) > 0) await page.click("#reset");
    const first = await runWith(page, mock.port, "first of the continued pair", {});
    const continued = await runWith(page, mock.port, "second of the continued pair", {
      flags: "--continue",
    });
    const second = turnsOf(mock).at(-1);
    outcomes.push({
      name: "[effect:--continue] a continued run carries the earlier turn in the same session",
      ok:
        continued.status === "exit 0" &&
        sessionOf(first.raw) !== "" &&
        sessionOf(continued.raw) === sessionOf(first.raw) &&
        (second?.messageCount ?? 0) > 1,
      detail: `status "${continued.status}", sessions ${sessionOf(first.raw)} then ${sessionOf(continued.raw)}, messages ${String(second?.messageCount)}`,
    });
    const forked = await runWith(page, mock.port, "third, forked", {
      flags: "--continue --fork-session",
    });
    outcomes.push({
      name: "[effect:--fork-session] a forked continue answers in a new session",
      ok:
        forked.status === "exit 0" &&
        sessionOf(forked.raw) !== "" &&
        sessionOf(forked.raw) !== sessionOf(continued.raw),
      detail: `status "${forked.status}", sessions ${sessionOf(continued.raw)} then ${sessionOf(forked.raw)}`,
    });
  } finally {
    await harness.close();
  }

  return outcomes;
}
