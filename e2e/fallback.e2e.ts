import { startHarness, type Harness } from "../src/testing/browser-harness.ts";
import { startFakeRegistry } from "isomorphic-claude-code/testing/fake-registry.ts";
import type { RegistryFault } from "isomorphic-claude-code/testing/fake-registry.ts";
import { TEXT_REPLY, type MockMessages } from "isomorphic-claude-code/testing/mock-server.ts";
import { enableLatest, sendAndFinish, type Outcome } from "./driver.ts";

/** A failure the fake registry is made to produce, and the stage the page must name for it. */
interface FaultCase {
  readonly label: string;
  readonly fault: RegistryFault;
  readonly stage: string;
  /** What the message must say, beyond the stage. */
  readonly mentions: string;
}

/** The four ways latest mode can fail that the page must survive, one at a time. */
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

/** The assertions of the fallback flow, in the order they run. `--list` prints these; a run that does not reach one reports it failed. */
export const ASSERTIONS: readonly string[] = FAULTS.flatMap(({ label, stage }) => [
  `${label}: the source line says the page fell back to build-time at the ${stage} stage, naming why`,
  `${label}: a plain reply still completes with status exit 0`,
  `${label}: the reply is the scripted text`,
  `${label}: the page raised no uncaught error`,
]);

/** What the source line says for a fall back at `stage`: the build-time version, the stage and a message. */
function fellBackAt(stage: string): RegExp {
  return new RegExp(`^fell back to build-time \\d+\\.\\d+\\.\\d+[^:\\s]*: ${stage}: .+`);
}

/** Records one assertion's outcome. */
type Check = (name: string, ok: boolean, detail: string) => void;

/** Forces one failure in a fresh page and checks what the page says and does, stopping the registry and the browser afterwards. */
async function runFault(harness: Harness, mock: MockMessages, fault: FaultCase, check: Check) {
  const { label, stage, mentions } = fault;
  const registry = await startFakeRegistry({ fault: fault.fault });
  const session = await harness.launchBrowser();
  try {
    await enableLatest(session.page, registry.url, mock.port);
    const result = await sendAndFinish(session.page, "say hi");
    check(
      `${label}: the source line says the page fell back to build-time at the ${stage} stage, naming why`,
      fellBackAt(stage).test(result.source) && result.source.includes(mentions),
      JSON.stringify(result.source.slice(0, 200)),
    );
    check(
      `${label}: a plain reply still completes with status exit 0`,
      result.status === "exit 0",
      `status "${result.status}"`,
    );
    check(
      `${label}: the reply is the scripted text`,
      result.output.includes(TEXT_REPLY),
      JSON.stringify(result.output.slice(0, 80)),
    );
    const uncaught = session.errors.filter((error) => error.startsWith("pageerror"));
    check(
      `${label}: the page raised no uncaught error`,
      uncaught.length === 0,
      uncaught.length === 0 ? "none" : uncaught.join(" | ").slice(0, 400),
    );
  } finally {
    await session.close();
    await registry.close();
  }
}

/**
 * Forces each failure of latest mode in a fresh page, one after another so only one browser runs at a time, and checks that the page says where it fell back and still answers a plain message through the build-time bundle.
 * The harness, the registry and the browser are stopped before returning, even after an error.
 * @returns The outcome of each assertion.
 */
export async function runFallback(): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  const check: Check = (name, ok, detail) => {
    outcomes.push({ name, ok, detail });
  };
  const harness = await startHarness({ mock: "text" });
  try {
    const [mock] = harness.mocks;
    if (mock === undefined) throw new Error("the harness started no mock");
    await FAULTS.reduce(async (previous, fault) => {
      await previous;
      await runFault(harness, mock, fault, check);
    }, Promise.resolve());
  } finally {
    await harness.close();
  }

  return outcomes;
}
