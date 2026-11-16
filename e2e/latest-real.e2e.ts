import { startHarness } from "../src/testing/browser-harness.ts";
import { enableLatest, finished, type Outcome } from "./driver.ts";

/** The registry latest mode is pointed at: the public npm registry, so the run downloads the newest published platform package. */
const REAL_REGISTRY = "https://registry.npmjs.org";

/** How long the download, the unpack and the build in the browser may take together: the platform package is on the order of 160 MB compressed. */
const REAL_RUN_TIMEOUT_MS = 1_200_000;

/** The assertions of the real run, in the order they run. `--list` prints these. */
export const ASSERTIONS: readonly string[] = [
  "a message sent with Latest on and the real registry completes with status exit 0",
  "the source line says which bundle ran: the newest release or the fall back with its reason",
];

/**
 * Runs the page once with Latest on against the real npm registry and prints the source line, which is the evidence: it says whether the newest published Claude Code ran or the page fell back to the build-time bundle and why.
 * Either source passes, because what is asserted is that the page completed a reply, never the outcome of the network.
 * @returns The outcome of each assertion.
 */
export async function runLatestReal(): Promise<Outcome[]> {
  const harness = await startHarness({ mock: "text" });
  try {
    const [mock] = harness.mocks;
    if (mock === undefined) throw new Error("the harness started no mock");
    const session = await harness.launchBrowser();
    try {
      const { page } = session;
      await enableLatest(page, REAL_REGISTRY, mock.port);
      await page.fill("#prompt", "say hi");
      await page.click("#run");
      await page.waitForFunction(
        () => (document.querySelector("#status")?.textContent.trim() ?? "").startsWith("exit "),
        null,
        { timeout: REAL_RUN_TIMEOUT_MS },
      );
      const result = await finished(page);
      const source = result.source.slice(0, 300);
      console.log(`REAL-LATEST ${source}`);

      return [
        {
          name: ASSERTIONS[0] ?? "",
          ok: result.status === "exit 0",
          detail: `status "${result.status}"`,
        },
        {
          name: ASSERTIONS[1] ?? "",
          ok: source.startsWith("running latest") || source.startsWith("fell back"),
          detail: JSON.stringify(source),
        },
      ];
    } finally {
      await session.close();
    }
  } finally {
    await harness.close();
  }
}
