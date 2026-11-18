import { startHarness, type Harness } from "../src/testing/browser-harness.ts";
import { startFakeRegistry } from "claude-runtime/testing/fake-registry.ts";
import type { RegistryFault } from "claude-runtime/testing/fake-registry.ts";
import { TEXT_REPLY, type MockMessages } from "claude-runtime/testing/mock-server.ts";
import {
  SYNTHETIC_BANNER,
  SYNTHETIC_OUTPUT_FILE,
  syntheticCliModules,
} from "claude-runtime/testing/synthetic-cli.ts";
import { failedToLoad, sendAndFinish, setGateway, type Outcome } from "./driver.ts";

/** The version the fake registry publishes as `latest`, and an older one beside it; both carry the synthetic program. */
const NEWEST = "7.7.7";
const OLDER = "7.6.0";

/** A failure the fake registry is made to produce, and the stage the page must name for it. */
interface FaultCase {
  readonly label: string;
  readonly fault: RegistryFault;
  readonly stage: string;
  /** What the message must say, beyond the stage. */
  readonly mentions: string;
}

/** The ways loading a version can fail that the page must say, one at a time. */
const FAULTS: readonly FaultCase[] = [
  {
    label: "a packument that answers 404",
    fault: "packument-404",
    stage: "packument",
    mentions: "404",
  },
  {
    label: "a corrupt tarball",
    fault: "tarball-corrupt",
    stage: "download",
    mentions: "TarCorruptError",
  },
  {
    label: "a binary of an unrecognised layout",
    fault: "unrecognised-layout",
    stage: "extract",
    mentions: "not a 64-bit",
  },
  {
    label: "a bundle whose smoke test fails",
    fault: "bundle-fails-to-boot",
    stage: "smoke",
    mentions: "synthetic boot failure",
  },
];

/** The assertions of the versions flow, in the order they run. `--list` prints these; a run that does not reach one reports it failed. */
export const ASSERTIONS: readonly string[] = [
  "the version control lists the registry's releases, newest first",
  "a message on the latest tag runs the newest version: the source line names it",
  "the output is what the synthetic program printed, built in the browser from the fixture",
  "the synthetic program reached the mock's Messages API with the prompt and a tool",
  "the synthetic program wrote its file through the shimmed file system",
  "the registry served the newest version's tarball once",
  "picking an older version and sending runs that version",
  "the registry served each version's tarball once",
  "a new tab on the newest version says its bundle came from the cache",
  "the newest version was not downloaded again",
  "the page raised no uncaught error",
  ...FAULTS.flatMap(({ label, stage }) => [
    `${label}: the status says the Claude Code could not be loaded at the ${stage} stage, naming why`,
    `${label}: nothing ran and the page raised no uncaught error`,
  ]),
];

/** The requests the registry served for tarballs of a version. */
function tarballRequests(requests: readonly { path: string }[], version: string): number {
  return requests.filter(({ path }) => path.endsWith(`-${version}.tgz`)).length;
}

/** Records one assertion's outcome. */
type Check = (name: string, ok: boolean, detail: string) => void;

/** Serves two synthetic versions, picks each on the page, and checks what runs and what the cache keeps. */
async function runVersionFlow(harness: Harness, mock: MockMessages, check: Check): Promise<void> {
  const registry = await startFakeRegistry({
    version: NEWEST,
    modules: syntheticCliModules(NEWEST),
    otherVersions: [OLDER],
    otherModules: syntheticCliModules,
  });
  const search = `?registry=${encodeURIComponent(registry.url)}`;
  const session = await harness.launchBrowser(search);
  try {
    const { page } = session;
    await setGateway(page, mock.port);
    await page.waitForFunction(() => document.querySelector("#version") !== null);
    await page.click("#version");
    await page.waitForFunction(
      () => document.querySelectorAll('[role="option"]').length >= 3,
      null,
      {
        timeout: 30_000,
      },
    );
    const listed = await page.$$eval('[role="option"]', (options) =>
      options.map((option) => option.textContent.trim()),
    );
    check(
      ASSERTIONS[0] ?? "",
      JSON.stringify(listed) === JSON.stringify(["latest", NEWEST, OLDER]),
      JSON.stringify(listed),
    );
    await page.keyboard.press("Escape");

    const first = await sendAndFinish(page, "say hi from the fixture");
    check(
      ASSERTIONS[1] ?? "",
      first.source === `running Claude Code ${NEWEST}`,
      JSON.stringify(first.source.slice(0, 200)),
    );
    const expected = `${SYNTHETIC_BANNER} ${NEWEST}: ${TEXT_REPLY}`;
    check(
      ASSERTIONS[2] ?? "",
      first.status === "exit 0" && first.output.includes(expected),
      `status "${first.status}", output ${JSON.stringify(first.output.slice(0, 120))}`,
    );
    const request = mock.requests.at(-1);
    check(
      ASSERTIONS[3] ?? "",
      request !== undefined &&
        request.url.startsWith("/v1/messages") &&
        request.toolCount === 1 &&
        request.shape.includes("say hi from the fixture"),
      request === undefined ? "no request" : `${request.url}: ${request.shape}`,
    );
    check(
      ASSERTIONS[4] ?? "",
      first.files.includes(SYNTHETIC_OUTPUT_FILE) && first.files.includes(expected),
      JSON.stringify(first.files.slice(0, 120)),
    );
    check(
      ASSERTIONS[5] ?? "",
      tarballRequests(registry.requests, NEWEST) === 1,
      `${String(tarballRequests(registry.requests, NEWEST))} tarball requests`,
    );

    await page.click("#version");
    await page.click(`[role="option"]:has-text("${OLDER}")`);
    const older = await sendAndFinish(page, "say hi from the older version");
    check(
      ASSERTIONS[6] ?? "",
      older.source === `running Claude Code ${OLDER}` &&
        older.status === "exit 0" &&
        older.output.includes(`${SYNTHETIC_BANNER} ${OLDER}: ${TEXT_REPLY}`),
      `source ${JSON.stringify(older.source)}, status "${older.status}"`,
    );
    check(
      ASSERTIONS[7] ?? "",
      tarballRequests(registry.requests, NEWEST) === 1 &&
        tarballRequests(registry.requests, OLDER) === 1,
      `${NEWEST}: ${String(tarballRequests(registry.requests, NEWEST))}, ${OLDER}: ${String(tarballRequests(registry.requests, OLDER))}`,
    );

    // A tab of the same browser shares its storage, where the cache is kept.
    const again = await session.openTab(`${search}&version=${NEWEST}`);
    await setGateway(again.page, mock.port);
    const second = await sendAndFinish(again.page, "say hi again");
    check(
      ASSERTIONS[8] ?? "",
      second.source === `running Claude Code ${NEWEST} (from cache)` && second.status === "exit 0",
      `source ${JSON.stringify(second.source)}, status "${second.status}"`,
    );
    check(
      ASSERTIONS[9] ?? "",
      tarballRequests(registry.requests, NEWEST) === 1,
      `${String(tarballRequests(registry.requests, NEWEST))} tarball requests`,
    );
    const uncaught = session.errors.filter((error) => error.startsWith("pageerror"));
    check(
      ASSERTIONS[10] ?? "",
      uncaught.length === 0,
      uncaught.length === 0 ? "none" : uncaught.join(" | ").slice(0, 400),
    );
  } finally {
    await session.close();
    await registry.close();
  }
}

/** Forces one failure in a fresh page and checks what the page says and that nothing ran. */
async function runFault(harness: Harness, mock: MockMessages, fault: FaultCase, check: Check) {
  const { label, stage, mentions } = fault;
  const registry = await startFakeRegistry({ fault: fault.fault });
  const session = await harness.launchBrowser(`?registry=${encodeURIComponent(registry.url)}`);
  try {
    await setGateway(session.page, mock.port);
    await session.page.fill("#prompt", "say hi");
    await session.page.click("#run");
    const status = await failedToLoad(session.page);
    check(
      `${label}: the status says the Claude Code could not be loaded at the ${stage} stage, naming why`,
      status.startsWith(`could not load Claude Code: ${stage}: `) && status.includes(mentions),
      JSON.stringify(status.slice(0, 200)),
    );
    const uncaught = session.errors.filter((error) => error.startsWith("pageerror"));
    const frames = await session.page.locator("iframe").count();
    check(
      `${label}: nothing ran and the page raised no uncaught error`,
      frames === 0 && uncaught.length === 0,
      `${String(frames)} frames, ${uncaught.length === 0 ? "no errors" : uncaught.join(" | ").slice(0, 300)}`,
    );
  } finally {
    await session.close();
    await registry.close();
  }
}

/**
 * Serves synthetic Claude Code versions from the fake registry and checks that the page lists them, loads the one picked, builds it in the browser, caches it per version, and says which stage failed for each way a load can fail.
 * The harness, the registries and the browsers are stopped before returning, even after an error.
 * @returns The outcome of each assertion.
 */
export async function runVersions(): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  const check: Check = (name, ok, detail) => {
    outcomes.push({ name, ok, detail });
  };
  const harness = await startHarness({
    mock: "text",
    claudeCode: { registry: "http://127.0.0.1:1", version: "latest" },
  });
  try {
    const [mock] = harness.mocks;
    if (mock === undefined) throw new Error("the harness started no mock");
    await runVersionFlow(harness, mock, check);
    await FAULTS.reduce(async (previous, fault) => {
      await previous;
      await runFault(harness, mock, fault, check);
    }, Promise.resolve());
  } finally {
    await harness.close();
  }

  return outcomes;
}
