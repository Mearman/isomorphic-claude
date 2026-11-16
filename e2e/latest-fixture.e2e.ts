import { startHarness } from "../src/testing/browser-harness.ts";
import { startFakeRegistry } from "isomorphic-claude-code/testing/fake-registry.ts";
import { TEXT_REPLY } from "isomorphic-claude-code/testing/mock-server.ts";
import {
  SYNTHETIC_BANNER,
  SYNTHETIC_OUTPUT_FILE,
  syntheticCliModules,
} from "isomorphic-claude-code/testing/synthetic-cli.ts";
import { enableLatest, sendAndFinish, type Outcome } from "./driver.ts";

/** The version the synthetic program declares and the fake registry publishes as latest. */
const FIXTURE_VERSION = "7.7.7";

/** The assertions of the fixture flow, in the order they run. `--list` prints these; a run that does not reach one reports it failed. */
export const ASSERTIONS: readonly string[] = [
  "the source line says the page runs the fixture's version as latest",
  "a message sent through the page completes with status exit 0",
  "the output is what the synthetic program printed, built in the browser from the fixture",
  "the synthetic program reached the mock's Messages API with the prompt and a tool",
  "the synthetic program wrote its file through the shimmed file system",
  "the registry served the tarball once",
  "a second page load says the bundle came from the cache",
  "a second message on the cached bundle completes with the synthetic output",
  "the second load downloaded nothing: the registry still served the tarball once",
  "the page raised no uncaught error",
];

/** The requests the registry served for the platform package's tarball. */
function tarballRequests(requests: readonly { path: string }[]): number {
  return requests.filter(({ path }) => path.endsWith(".tgz")).length;
}

/**
 * Serves a synthetic platform package from the fake registry, turns Latest on, and checks that the page downloads it, builds it in the browser with esbuild-wasm, runs it and answers a message with what it prints; then loads the page again and checks that the cache supplies the bundle with no second download.
 * The harness, the registry and the browser are stopped before returning, even after an error.
 * @returns The outcome of each assertion.
 */
export async function runLatestFixture(): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  const check = (name: string, ok: boolean, detail: string): void => {
    outcomes.push({ name, ok, detail });
  };
  const harness = await startHarness({ mock: "text" });
  const registry = await startFakeRegistry({
    version: FIXTURE_VERSION,
    modules: syntheticCliModules(FIXTURE_VERSION),
  });
  try {
    const [mock] = harness.mocks;
    if (mock === undefined) throw new Error("the harness started no mock");
    const session = await harness.launchBrowser();
    try {
      const { page } = session;
      await enableLatest(page, registry.url, mock.port);
      const first = await sendAndFinish(page, "say hi from the fixture");
      check(
        "the source line says the page runs the fixture's version as latest",
        first.source === `running latest ${FIXTURE_VERSION}`,
        JSON.stringify(first.source.slice(0, 200)),
      );
      check(
        "a message sent through the page completes with status exit 0",
        first.status === "exit 0",
        `status "${first.status}"`,
      );
      const expected = `${SYNTHETIC_BANNER} ${FIXTURE_VERSION}: ${TEXT_REPLY}`;
      check(
        "the output is what the synthetic program printed, built in the browser from the fixture",
        first.output.includes(expected),
        JSON.stringify(first.output.slice(0, 120)),
      );
      const request = mock.requests.at(-1);
      check(
        "the synthetic program reached the mock's Messages API with the prompt and a tool",
        request !== undefined &&
          request.url.startsWith("/v1/messages") &&
          request.toolCount === 1 &&
          request.shape.includes("say hi from the fixture"),
        request === undefined ? "no request" : `${request.url}: ${request.shape}`,
      );
      check(
        "the synthetic program wrote its file through the shimmed file system",
        first.files.includes(SYNTHETIC_OUTPUT_FILE) && first.files.includes(expected),
        JSON.stringify(first.files.slice(0, 120)),
      );
      check(
        "the registry served the tarball once",
        tarballRequests(registry.requests) === 1,
        `${String(tarballRequests(registry.requests))} tarball requests`,
      );

      await page.reload();
      await enableLatest(page, registry.url, mock.port);
      const second = await sendAndFinish(page, "say hi again");
      check(
        "a second page load says the bundle came from the cache",
        second.source === `running latest ${FIXTURE_VERSION} (from cache)`,
        JSON.stringify(second.source.slice(0, 200)),
      );
      check(
        "a second message on the cached bundle completes with the synthetic output",
        second.status === "exit 0" && second.output.includes(expected),
        `status "${second.status}", output ${JSON.stringify(second.output.slice(0, 80))}`,
      );
      check(
        "the second load downloaded nothing: the registry still served the tarball once",
        tarballRequests(registry.requests) === 1,
        `${String(tarballRequests(registry.requests))} tarball requests`,
      );
      const uncaught = session.errors.filter((error) => error.startsWith("pageerror"));
      check(
        "the page raised no uncaught error",
        uncaught.length === 0,
        uncaught.length === 0 ? "none" : uncaught.join(" | ").slice(0, 400),
      );
    } finally {
      await session.close();
    }
  } finally {
    await registry.close();
    await harness.close();
  }

  return outcomes;
}
