import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import type { Duplex } from "node:stream";
import { chromium } from "playwright-core";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { ISOLATION_HEADERS } from "../server/isolation.ts";
import { originOf, type RelayTarget } from "../server/proxy.ts";
import { createServer } from "../server/server.ts";
import { isAnthropicHost } from "claude-runtime/host/relay.ts";
import { CACHE_DIRECTORY } from "claude-runtime/latest/cache.ts";
import { closeServer, listenOnFreePort } from "claude-runtime/testing/http-client.ts";
import { startMockMessages } from "claude-runtime/testing/mock-server.ts";
import { startRegistryMirror } from "claude-runtime/testing/registry-mirror.ts";
import type { MockMessages, MockOptions, MockScript } from "claude-runtime/testing/mock-server.ts";

/** One mock to start: a script name, or the mock's full options. */
export type MockSpec = MockScript | Omit<MockOptions, "port">;

/** A handler for a route the harness serves beside the page: it answers the request itself. */
export type RouteHandler = (request: IncomingMessage, response: ServerResponse) => void;

/** What `startHarness` starts; each part has a default. */
export interface HarnessOptions {
  /** The mocks to start, one per entry, each on a free port; a single entry may be given bare. Defaults to one `"text"` mock. */
  mock?: MockSpec | readonly MockSpec[];
  /** The built page. Defaults to `dist/page` under the repository. */
  pageDir?: string;
  /** The Claude Code the page opens on: a registry and a version in it. Without it the harness starts a mirror of `E2E_REGISTRY` (the public npm registry by default) that keeps its tarballs in `E2E_NPM_CACHE`, and the page opens on `CLAUDE_CODE_VERSION` (the registry's `latest` tag by default). */
  claudeCode?: ClaudeCodeSource;
  /** The index in `mock` of the mock the page server's host relay reaches in place of every Anthropic host (the API, the sign-in service and the rest), so a test can see what arrives. Without it the relay would reach the real services. */
  anthropicUpstreamMock?: number;
  /** The origin the page server's host relay reaches in place of every Anthropic host, read for each request, for a test whose mock changes from run to run; it takes the place of `anthropicUpstreamMock`. */
  /** Hosts besides Anthropic's that the page server's host relay admits, as a server's own configuration lists them, each reached at the mock that stands for Anthropic's services, so a run can address a public host (a download, an error-report intake) that a test serves. */
  relayHosts?: readonly string[];
  anthropicUpstream?: () => string;
  /** Seeds the page's bundle cache with a bundle built in Node (`pnpm run build:bundle`) before the page opens, so it neither downloads nor builds Claude Code in the browser: that build holds several gigabytes of the renderer for a run of cases that only need the CLI. Defaults to the bundle under `dist` when `E2E_PREBUILT_BUNDLE` is `1`. */
  prebuilt?: PrebuiltBundle;
  /** Extra routes answered ahead of the server's own, keyed by exact request path (query string excluded). They carry the isolation headers. */
  extraRoutes?: Readonly<Record<string, RouteHandler>>;
}

/** A page in a running browser, and what went wrong on it. */
export interface BrowserSession {
  page: Page;
  /** The page's uncaught errors (`pageerror`) and its `console.error` messages, in order; a clean run leaves it empty. */
  errors: string[];
  /** Opens another page in the same browser context, so it shares this page's storage as a second tab does. `search` is appended to the page's address (`?session=a`). */
  openTab: (search?: string) => Promise<{ page: Page; errors: string[] }>;
  /** Closes this browser alone; `Harness.close` does so for any left open. */
  close: () => Promise<void>;
}

/** Which Claude Code the page opens on: a registry and a version or dist-tag in it. */
export interface ClaudeCodeSource {
  readonly registry: string;
  readonly version: string;
}

/** A running page server and its mocks. */
export interface Harness {
  /** The page's address, with a free port the server picked. */
  pageUrl: string;
  /** The port the page server listens on. */
  port: number;
  /** The Claude Code every page this harness opens is pointed at, through the address. */
  claudeCode: ClaudeCodeSource;
  /** The started mocks, in the order of `HarnessOptions.mock`; each records the requests it received. */
  mocks: readonly MockMessages[];
  /** The mocks' ports, in the same order. */
  mockPorts: readonly number[];
  /** Launches a headless Chromium (found by `resolveChromium`), opens the page and captures its errors. `search` is appended to the page's address. */
  launchBrowser: (search?: string) => Promise<BrowserSession>;
  /** Seeds the prebuilt bundle (see `HarnessOptions.prebuilt`) into the cache of a browser this harness did not launch, such as a Chrome a test starts itself; nothing without a prebuilt bundle. */
  seedBundleCache: (context: BrowserContext) => Promise<void>;
  /** Stops every browser, the page server and the mocks, so no port the harness took is left bound. */
  close: () => Promise<void>;
}

const REPOSITORY = path.resolve(import.meta.dirname, "..", "..");

/** A Claude Code bundle built in Node, as `pnpm run build:bundle` leaves it. */
export interface PrebuiltBundle {
  /** The version the bundle is, which the page's cache names it by. */
  readonly version: string;
  /** The bundle and its text assets. */
  readonly bundlePath: string;
  readonly assetsPath: string;
}

/** The path the harness serves a prebuilt bundle at, for the page's origin to fetch and store. */
const PREBUILT_ROUTE = "/__prebuilt-bundle.json";
/** A small page of the same origin the seeding runs from, so the bundle is never opened as a document. */
const SEED_ORIGIN_ROUTE = "/__seed-origin";

/** The bundle under `dist` when `E2E_PREBUILT_BUNDLE=1`, else none. */
function prebuiltFromEnvironment(): PrebuiltBundle | undefined {
  if (process.env["E2E_PREBUILT_BUNDLE"] !== "1") return undefined;
  const dist = path.join(REPOSITORY, "dist");
  const bundlePath = path.join(dist, "cli.browser.mjs");
  const assetsPath = path.join(dist, "assets.json");
  const versionPath = path.join(dist, "version.json");
  if (![bundlePath, assetsPath, versionPath].every((file) => existsSync(file))) {
    throw new Error("E2E_PREBUILT_BUNDLE=1 needs the bundle: run `pnpm run build:bundle` first");
  }
  const parsed: unknown = JSON.parse(readFileSync(versionPath, "utf8"));
  const version: unknown =
    typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "version") : undefined;
  if (typeof version !== "string") throw new Error("dist/version.json names no version");

  return { version, bundlePath, assetsPath };
}

/** The public npm registry, which the mirror reads Claude Code from unless `E2E_REGISTRY` names another. */
const PUBLIC_REGISTRY = "https://registry.npmjs.org";

/** Starts the mirror of the registry the scripts read Claude Code from, and names the version the page opens on. */
async function startPinnedMirror(): Promise<{
  mirror: Awaited<ReturnType<typeof startRegistryMirror>>;
  source: ClaudeCodeSource;
}> {
  const mirror = await startRegistryMirror({
    upstream: process.env["E2E_REGISTRY"] ?? PUBLIC_REGISTRY,
    cacheDir:
      process.env["E2E_NPM_CACHE"] ?? path.join(REPOSITORY, "..", "..", ".cache", "npm-tarballs"),
  });

  return {
    mirror,
    source: { registry: mirror.url, version: process.env["CLAUDE_CODE_VERSION"] ?? "latest" },
  };
}

/** An address query that points the page at a Claude Code, keeping the parameters it already has (a `version` or `registry` already there wins). */
export function withClaudeCode(search: string, source: ClaudeCodeSource): string {
  const params = new URLSearchParams(search);
  if (!params.has("registry")) params.set("registry", source.registry);
  if (!params.has("version")) params.set("version", source.version);

  return `?${params.toString()}`;
}
/**
 * Fails when the harness seeded a bundle built in Node and the page built Claude Code itself anyway: that build holds several gigabytes of the renderer, which is what seeding avoids. Call it once the page's first run has started; it does nothing when no bundle was seeded.
 */
export async function assertPrebuiltBundleUsed(
  page: Readonly<Pick<Page, "innerText">>,
): Promise<void> {
  if (process.env["E2E_PREBUILT_BUNDLE"] !== "1") return;
  const shown = await page.innerText("body");
  if (!shown.includes("(from cache)")) {
    throw new Error("the page did not take the prebuilt bundle from its cache");
  }
}

/** How long the page may take to load: a host running many agent sessions can take far longer than Playwright's 30 seconds to start a browser and serve the page. */
const LOAD_TIMEOUT_MS = 180_000;
const LOOPBACK = "127.0.0.1";
/** The directory Playwright keeps a browser under in its cache, and the binary's name inside. */
const SHELL_BINARY = "chrome-headless-shell";
const SHELL_DIRECTORY = /^chromium_headless_shell-(\d+)$/;

/** Where `resolveChromium` looks: injectable so a test needs no installed browser. */
export interface ChromiumSearch {
  /** The environment: `CHROME` names a binary outright. */
  env: Readonly<Record<string, string | undefined>>;
  /** The Playwright cache directories to search, newest browser first within each. */
  cacheRoots: readonly string[];
}

/** The Playwright cache directories of a home directory on macOS and on Linux. */
export function defaultCacheRoots(home: string): readonly string[] {
  return [
    path.join(home, "Library", "Caches", "ms-playwright"),
    path.join(home, ".cache", "ms-playwright"),
  ];
}

/** Whether `file` is a regular file. */
function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/** The names in `directory`, or none when it cannot be read. */
function namesIn(directory: string): readonly string[] {
  try {
    return readdirSync(directory);
  } catch {
    return [];
  }
}

/** The binaries of the headless shells in one cache directory, the highest revision first. */
function shellsIn(root: string): readonly string[] {
  const revisions = namesIn(root)
    .map((name) => ({ name, revision: Number(SHELL_DIRECTORY.exec(name)?.[1]) }))
    .filter((entry) => Number.isFinite(entry.revision))
    .sort((a, b) => b.revision - a.revision);

  return revisions.flatMap(({ name }) =>
    namesIn(path.join(root, name))
      .filter((child) => child.startsWith(`${SHELL_BINARY}-`))
      .sort()
      .map((child) => path.join(root, name, child, SHELL_BINARY))
      .filter(isFile),
  );
}

/**
 * The Chromium binary to drive: `CHROME` when set, else the newest `chromium_headless_shell-<revision>/chrome-headless-shell-*` binary in the first Playwright cache directory that holds one. Throws an error that says where it looked when none is found, or when `CHROME` names no file.
 */
export function resolveChromium(search: Readonly<ChromiumSearch>): string {
  const named = search.env["CHROME"];
  if (named !== undefined && named !== "") {
    if (!isFile(named)) throw new Error(`CHROME is set to ${named}, which is not a file`);

    return named;
  }
  for (const root of search.cacheRoots) {
    const [first] = shellsIn(root);
    if (first !== undefined) return first;
  }

  throw new Error(
    `no Chromium found: set CHROME, or install one with playwright (looked for chromium_headless_shell-*/${SHELL_BINARY}-*/${SHELL_BINARY} under ${search.cacheRoots.join(", ")})`,
  );
}

/** A server that answers an exact path in `routes` itself, with the isolation headers, and passes every other request, and every upgrade request, to `inner`. */
function withRoutes(
  inner: http.Server,
  routes: Readonly<Record<string, RouteHandler>>,
): http.Server {
  const outer = http.createServer((request, response) => {
    const pathname = (request.url ?? "/").split(/[?#]/, 1)[0] ?? "/";
    const handler = Object.hasOwn(routes, pathname) ? routes[pathname] : undefined;
    if (handler === undefined) {
      inner.emit("request", request, response);

      return;
    }
    for (const [name, value] of Object.entries(ISOLATION_HEADERS)) response.setHeader(name, value);
    handler(request, response);
  });
  outer.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    inner.emit("upgrade", request, socket, head);
  });

  return outer;
}

/** The specs as a list. */
function specList(mock: HarnessOptions["mock"]): readonly MockSpec[] {
  if (mock === undefined) return ["text"];

  return typeof mock === "string" || !(Symbol.iterator in mock) ? [mock] : mock;
}

/** The key the built page names its cache entries by: the page's own build records it beside the pack of shims, and a key computed anywhere else would differ. */
function pageShimKey(pageDir: string): string {
  const assets = path.join(pageDir, "assets");
  const file = readdirSync(assets).find((name) => /^_virtual_shim-pack-.*\.js$/.test(name));
  if (file === undefined)
    throw new Error(`${assets} holds no shim pack to read the cache key from`);
  const key = /`([0-9a-f]{16})`;export\{/.exec(readFileSync(path.join(assets, file), "utf8"))?.[1];
  if (key === undefined) throw new Error(`${file} records no cache key`);

  return key;
}

/** Writes the prebuilt bundle into the origin's private file system under the name the page's cache looks for, from a page of that origin. */
async function seedBundleCache(
  context: BrowserContext,
  pageUrl: string,
  entry: { readonly version: string; readonly shimKey: string },
): Promise<void> {
  const { version, shimKey } = entry;
  const seeder = await context.newPage();
  try {
    await seeder.goto(`${pageUrl}${SEED_ORIGIN_ROUTE.slice(1)}`, { timeout: LOAD_TIMEOUT_MS });
    await seeder.evaluate(
      async ({ url, directory, name }) => {
        const response = await fetch(url);
        if (response.body === null) throw new Error("the prebuilt bundle has no body");
        const root = await navigator.storage.getDirectory();
        const handle = await (
          await root.getDirectoryHandle(directory, { create: true })
        ).getFileHandle(name, { create: true });
        // Streamed into the file: reading it as text would hold the whole bundle as a string several times over in the renderer.
        await response.body.pipeTo(await handle.createWritable());
      },
      {
        url: `${pageUrl}${PREBUILT_ROUTE.slice(1)}`,
        directory: CACHE_DIRECTORY,
        name: `${version}-${shimKey}.json`,
      },
    );
  } finally {
    await seeder.close();
  }
}

/**
 * Starts the page server (the repository's own `createServer`) and the mocks, each on a port the system picks, and returns what a browser test needs. Nothing is started in a browser until `launchBrowser` is called. Call `close` when done, even after a failure: it is safe to call twice.
 */
export async function startHarness(options: Readonly<HarnessOptions> = {}): Promise<Harness> {
  const mocks: MockMessages[] = [];
  const browsers: Browser[] = [];
  const { anthropicUpstreamMock } = options;
  /** The origin of the mock that stands for Anthropic's services. */
  const upstreamMock = (index: number): string => {
    const mock = mocks[index];
    if (mock === undefined) throw new Error("anthropicUpstreamMock names no started mock");

    return `http://${LOOPBACK}:${String(mock.port)}`;
  };
  const upstream =
    options.anthropicUpstream ??
    (anthropicUpstreamMock === undefined ? undefined : () => upstreamMock(anthropicUpstreamMock));
  const relayHosts = options.relayHosts ?? [];
  const pageServer = createServer({
    pageDir: options.pageDir ?? path.join(REPOSITORY, "dist", "page"),
    host: LOOPBACK,
    ...(upstream === undefined
      ? {}
      : {
          // An Anthropic host, or a host the test lists, is reached at the mock in its place, never the real service.
          relayUpstream: (target: Readonly<RelayTarget>) =>
            isAnthropicHost(target.host) || relayHosts.includes(target.host)
              ? upstream()
              : originOf(target),
        }),
    relay: { hosts: relayHosts, anyHost: false },
  });
  const prebuilt = options.prebuilt ?? prebuiltFromEnvironment();
  const prebuiltBody =
    prebuilt === undefined
      ? undefined
      : `{"bundle":${JSON.stringify(readFileSync(prebuilt.bundlePath, "utf8"))},"assets":${readFileSync(prebuilt.assetsPath, "utf8")}}`;
  const routes: Record<string, RouteHandler> = {
    ...options.extraRoutes,
    ...(prebuiltBody === undefined
      ? {}
      : {
          [SEED_ORIGIN_ROUTE]: (_request, response) => {
            response.setHeader("content-type", "text/plain");
            response.end("seed");
          },
          [PREBUILT_ROUTE]: (_request, response) => {
            response.setHeader("content-type", "application/json");
            response.end(prebuiltBody);
          },
        }),
  };
  const server = Object.keys(routes).length === 0 ? pageServer : withRoutes(pageServer, routes);
  let closed = false;
  let mirror: Awaited<ReturnType<typeof startRegistryMirror>> | undefined;

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await Promise.all(browsers.map(async (browser) => browser.close().catch(() => undefined)));
    await closeServer(server);
    await Promise.all(mocks.map(async (mock) => mock.close()));
    await mirror?.close();
  };

  try {
    const started = await Promise.allSettled(
      specList(options.mock).map(async (spec) =>
        startMockMessages(typeof spec === "string" ? { script: spec } : spec),
      ),
    );
    // Keep every mock that did start, in spec order, so `close` stops them even when another failed.
    for (const result of started) if (result.status === "fulfilled") mocks.push(result.value);
    for (const result of started) if (result.status === "rejected") throw result.reason;
    const port = await listenOnFreePort(server);
    const pinned = options.claudeCode === undefined ? await startPinnedMirror() : undefined;
    mirror = pinned?.mirror;
    const claudeCode = options.claudeCode ?? pinned?.source;
    if (claudeCode === undefined)
      throw new Error("the harness has no Claude Code to open the page on");
    const pageUrl = `http://${LOOPBACK}:${String(port)}/`;

    return {
      pageUrl,
      port,
      claudeCode,
      mocks,
      mockPorts: mocks.map((mock) => mock.port),
      seedBundleCache: async (context) => {
        if (prebuilt === undefined) return;
        await seedBundleCache(context, pageUrl, {
          version: prebuilt.version,
          shimKey: pageShimKey(options.pageDir ?? path.join(REPOSITORY, "dist", "page")),
        });
      },
      launchBrowser: async (search = "") => {
        const executablePath = resolveChromium({
          env: process.env,
          cacheRoots: defaultCacheRoots(homedir()),
        });
        const browser = await chromium.launch({ executablePath, args: ["--no-sandbox"] });
        browsers.push(browser);
        const context = await browser.newContext();
        // A script or a worker the page cannot load leaves only an event with no text, so the run's output names the request that failed. Requests the page itself gave up are left out.
        context.on("requestfailed", (request) => {
          const reason = request.failure()?.errorText;
          if (reason !== "net::ERR_ABORTED") {
            console.log(`[harness] a request failed: ${request.url()}: ${String(reason)}`);
          }
        });
        if (prebuilt !== undefined) {
          await seedBundleCache(context, pageUrl, {
            version: prebuilt.version,
            shimKey: pageShimKey(options.pageDir ?? path.join(REPOSITORY, "dist", "page")),
          });
        }
        const openTab = async (tabSearch = "") => {
          const page = await context.newPage();
          const errors: string[] = [];
          page.on("pageerror", (error) => {
            errors.push(`pageerror: ${error.message}`);
          });
          page.on("console", (message) => {
            if (message.type() === "error") errors.push(`console.error: ${message.text()}`);
          });
          // A renderer that ran out of memory, or a browser that went away, leaves a page that never answers: say so in the run's output, so a stall that follows it is read as that and not as a hang.
          page.on("crash", () => {
            errors.push("pageerror: the page crashed");
            console.log(`[harness] the page crashed: ${page.url()}`);
          });
          browser.on("disconnected", () => {
            console.log("[harness] the browser disconnected");
          });
          await page.goto(`${pageUrl}${withClaudeCode(tabSearch, claudeCode)}`, {
            timeout: LOAD_TIMEOUT_MS,
          });

          return { page, errors };
        };
        const first = await openTab(search);

        return {
          ...first,
          openTab,
          close: async () => {
            await browser.close();
          },
        };
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
