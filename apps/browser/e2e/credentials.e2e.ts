import type { Page } from "playwright-core";
import { assertPrebuiltBundleUsed, startHarness } from "../src/testing/browser-harness.ts";
import { finished, type Outcome } from "./driver.ts";

/** A made-up secret of the shape a key has; a run's persisted state and the page's storage must not hold it or its tail. */
const CANARY = "e2e-credential-canary-0123456789abcdefghij";

/** The tail of the secret that Claude Code is known to keep of an API key it has used. */
const CANARY_TAIL = CANARY.slice(-20);

/** The key the page gives a gateway run in place of any real one. */
const GATEWAY_KEY = "sk-throwaway-loopback-gateway";

/** How long the page may take to render its first control after it loads. */
const PAGE_READY_TIMEOUT_MS = 30_000;

/** The assertions of the credentials flow, in the order they run. The bracketed tags are what the gate pins. */
export const ASSERTIONS: readonly string[] = [
  "[credential-api-key] an api key typed on the page reaches the model as x-api-key, through the /anthropic relay",
  "[credential-oauth-token] an oauth token typed on the page reaches the model as a bearer token and no api key",
  "[credential-not-persisted] no stored database or web storage holds the secret or its tail",
  "[credential-not-persisted] the page keeps no scenario on window after the run, and a reload clears the field",
  "[gateway-still-works] a gateway run still reaches the mock through /gw with the throwaway key",
  "the page raised no errors",
];

/** Picks an auth kind from the control's list. */
async function chooseKind(page: Page, kind: string): Promise<void> {
  await page.click("#credential-kind");
  await page.getByRole("option", { name: kind, exact: true }).click();
}

/** Everything in the page's IndexedDB databases and web storage, as one text, so a secret in any record can be found. */
async function storedText(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const decoder = new TextDecoder();
    const text = (value: unknown): string => {
      if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return decoder.decode(value);

      return JSON.stringify(value, (_key, inner: unknown) =>
        inner instanceof ArrayBuffer || ArrayBuffer.isView(inner) ? text(inner) : inner,
      );
    };
    const settle = async <T>(request: IDBRequest<T>): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        request.addEventListener("success", () => {
          resolve(request.result);
        });
        request.addEventListener("error", () => {
          reject(request.error ?? new Error("request failed"));
        });
      });
    const readDatabase = async (name: string): Promise<string[]> => {
      const database = await settle(indexedDB.open(name));
      const rows = await Promise.all(
        Array.from(database.objectStoreNames).map(async (store) =>
          settle(database.transaction(store).objectStore(store).getAll()),
        ),
      );
      database.close();

      return [name, ...rows.flat().map(text)];
    };
    const names = (await indexedDB.databases()).flatMap(({ name }) =>
      name === undefined ? [] : [name],
    );
    const databases = await Promise.all(names.map(readDatabase));

    return [JSON.stringify(localStorage), JSON.stringify(sessionStorage), ...databases.flat()].join(
      "\n",
    );
  });
}

/** The most of a run's output an assertion's detail carries when the run did not exit 0. */
const OUTPUT_DETAIL_CHARS = 600;

/** Sends `prompt` and waits for the run's final status; `output` is the start of what the page showed, for a detail that says why a run did not exit 0. */
async function runOnce(page: Page, prompt: string): Promise<{ status: string; output: string }> {
  await page.fill("#prompt", prompt);
  await page.click("#run");
  const { status, output } = await finished(page);

  return {
    status,
    output:
      status === "exit 0" ? "" : ` output ${JSON.stringify(output.slice(-OUTPUT_DETAIL_CHARS))}`,
  };
}

/**
 * Drives the credential control in a real browser, against the shim bundle in `dist`, with the page server's `/anthropic` relay pointed at a mock: an API key and a subscription token each arrive as the right header, nothing of the secret is stored, and the gateway path still works.
 * Returns the outcome of each assertion; the caller decides the exit code. The harness is stopped before returning, even after an error.
 */
export async function runCredentials(): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  const check = (name: string, ok: boolean, detail: string): void => {
    outcomes.push({ name, ok, detail });
  };
  const harness = await startHarness({ mock: ["text"], anthropicUpstreamMock: 0 });
  try {
    const [mock] = harness.mocks;
    if (mock === undefined) throw new Error("the harness started no mock");
    const { page, errors } = await harness.launchBrowser();
    await page.waitForSelector("#prompt", { timeout: PAGE_READY_TIMEOUT_MS });
    const messages = (): typeof mock.requests =>
      mock.requests.filter((request) => request.url.startsWith("/v1/messages"));

    await chooseKind(page, "apiKey");
    await page.fill("#credential", CANARY);
    const { status: keyStatus, output: keyOutput } = await runOnce(page, "say hi");
    await assertPrebuiltBundleUsed(page);
    const keyed = messages().filter((request) => request.auth.apiKey === CANARY);
    check(
      ASSERTIONS[0] ?? "",
      keyStatus === "exit 0" && keyed.length > 0,
      `status "${keyStatus}", ${String(keyed.length)} request(s) carried the key${keyOutput}`,
    );

    await page.click("#reset");
    await chooseKind(page, "oauthToken");
    await page.fill("#credential", CANARY);
    const before = messages().length;
    const { status: tokenStatus, output: tokenOutput } = await runOnce(page, "say hi again");
    const bearer = messages()
      .slice(before)
      .filter((request) => request.auth.authorization === `Bearer ${CANARY}`);
    const keyAlso = messages()
      .slice(before)
      .filter((request) => request.auth.apiKey !== undefined);
    check(
      ASSERTIONS[1] ?? "",
      tokenStatus === "exit 0" && bearer.length > 0 && keyAlso.length === 0,
      `status "${tokenStatus}", ${String(bearer.length)} bearer request(s), ${String(keyAlso.length)} with an api key${tokenOutput}`,
    );

    const stored = await storedText(page);
    check(
      ASSERTIONS[2] ?? "",
      stored.length > 0 && !stored.includes(CANARY) && !stored.includes(CANARY_TAIL),
      `${String(stored.length)} characters of stored text searched`,
    );

    const scenarioLeft = await page.evaluate(() => "__SCENARIO" in window);
    await page.reload();
    await page.waitForSelector("#prompt", { timeout: PAGE_READY_TIMEOUT_MS });
    const fieldAfterReload = await page.locator("#credential").count();
    const kindAfterReload = (await page.textContent("#credential-kind")) ?? "";
    check(
      ASSERTIONS[3] ?? "",
      !scenarioLeft && fieldAfterReload === 0 && kindAfterReload.includes("gateway"),
      `scenario kept ${String(scenarioLeft)}, field count ${String(fieldAfterReload)}, kind "${kindAfterReload.trim()}"`,
    );

    await page.click("#reset");
    await page.fill("#gateway", String(mock.port));
    const { status: gatewayStatus, output: gatewayOutput } = await runOnce(
      page,
      "say hi through the gateway",
    );
    const viaGateway = messages().filter((request) => request.auth.apiKey === GATEWAY_KEY);
    check(
      ASSERTIONS[4] ?? "",
      gatewayStatus === "exit 0" && viaGateway.length > 0,
      `status "${gatewayStatus}", ${String(viaGateway.length)} request(s) with the throwaway key${gatewayOutput}`,
    );

    check(
      ASSERTIONS[5] ?? "",
      errors.length === 0,
      errors.length === 0 ? "none" : errors.join(" | ").slice(0, 400),
    );
  } finally {
    await harness.close();
  }

  return outcomes;
}
