import { RELAYED_LOCATION, relayAddressOf } from "../host/node-http-relay.ts";
import { exitOf, consoleLine, describeError } from "./dump.ts";
import type { FrameMessage, Output, Scenario, TerminalInput } from "../host/protocol.ts";

declare global {
  /** Bun's embedded text assets of the bundle, keyed by their `/$bunfs/` id, read by the bundle's `require`. */
  var __ASSETS: unknown;
}

/** How often progress goes to the page. */
const PROGRESS_INTERVAL_MS = 500;
/** How often the runner checks for an exit. */
const POLL_INTERVAL_MS = 100;
/** Time allowed after the exit for the last output to be written. */
const SETTLE_MS = 200;
/** The time allowed when the scenario sets none. */
const FALLBACK_TIMEOUT_MS = 900_000;
const REJECTION_LIMIT = 600;
const IMPORT_LIMIT = 900;
const CONSOLE_STREAMS = [
  ["log", "stdout"],
  ["info", "stdout"],
  ["error", "stderr"],
  ["warn", "stderr"],
] as const;

/** What one process run needs. */
export interface ProcessRun {
  readonly scenario: Scenario;
  /** Passes a message to the page. */
  readonly post: (message: FrameMessage) => void;
  /** The files to report with the progress and the end, or none when the process runs on a session and the page reads them from it. */
  readonly files: (() => Record<string, string>) | undefined;
  /** Subscribes to what is typed at the process's terminal; read only when the scenario has one. */
  readonly input: (deliver: (message: TerminalInput) => void) => void;
}

/**
 * Where a relay sends an address: the relay of the address itself, else that of the longest key ending in `/` that the address starts with, followed by the rest of the address; undefined when no key matches.
 * @param relays - Addresses mapped to where a request for them goes instead; a key ending in `/` stands for every address under it.
 * @param asked - The address as the process asks for it.
 */
export function relayOf(
  relays: Readonly<Record<string, string>>,
  asked: string,
): string | undefined {
  const exact = relays[asked];
  if (exact !== undefined) return exact;
  const under = Object.entries(relays)
    .filter(([key]) => key.endsWith("/") && asked.startsWith(key))
    .sort(([one], [other]) => other.length - one.length)[0];

  return under === undefined ? undefined : `${under[1]}${asked.slice(under[0].length)}`;
}

/**
 * A `fetch` that asks the relay in place of an address `relays` names and passes every other request on unchanged.
 * @param fetcher - The `fetch` that makes the requests.
 * @param relays - Addresses, each exactly as the process asks for it or, for a key ending in `/`, every address under it, mapped to where the request goes instead.
 */
export function relayedFetch(
  fetcher: typeof fetch,
  relays: Readonly<Record<string, string>>,
): typeof fetch {
  return async (input, init) => {
    const asked = input instanceof Request ? input.url : String(input);
    const relay = relayOf(relays, asked);
    if (relay === undefined) return fetcher(input, init);

    return fetcher(input instanceof Request ? new Request(relay, input) : relay, init);
  };
}

/** A reply of the Node http relay as Node's client must see it: a redirect's `location`, which the relay carries as `x-relayed-location` so that the browser does not follow it, put back. */
function withRelayedLocation(response: Response): Response {
  const location = response.headers.get(RELAYED_LOCATION);
  if (location === null) return response;
  const headers = new Headers(response.headers);
  headers.delete(RELAYED_LOCATION);
  headers.set("location", location);

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * The `fetch` that Node's http and https client of the shims sends with: an address `relays` names, or one on the page's origin, goes through `fetcher` as it is (`fetcher` applies the relays); any other goes to the page server's Node http relay, which reaches it under the server's host guard, as a browser would refuse the page a cross-origin request Node makes freely.
 * @param fetcher - The `fetch` the requests are made with, the run's relays already applied.
 * @param relays - The run's relays, by the address each stands in for.
 * @param origin - The page's origin, whose server holds the Node http relay.
 */
export function nodeHttpFetch(
  fetcher: typeof fetch,
  relays: Readonly<Record<string, string>>,
  origin: string,
): typeof fetch {
  return async (input, init) => {
    const asked = new URL(input instanceof Request ? input.url : String(input));
    if (asked.origin === origin || relayOf(relays, asked.href) !== undefined) {
      return fetcher(input, init);
    }
    const relayed = relayAddressOf(origin, asked);

    return withRelayedLocation(
      await fetcher(input instanceof Request ? new Request(relayed, input) : relayed, init),
    );
  };
}

/**
 * Joins the process's terminal to the page: what it writes is posted, and what is typed reaches its standard input. Keys typed before the shims have made that input wait for it. Returns a function that hands over any that are waiting.
 */
function connectTerminal(post: ProcessRun["post"], input: ProcessRun["input"]): () => void {
  const waiting: TerminalInput[] = [];
  const flush = (): void => {
    const push = globalThis.__STDIN_PUSH;
    const resize = globalThis.__TTY_RESIZE;
    if (push === undefined || resize === undefined) return;
    for (const message of waiting.splice(0)) {
      if (message.type === "input") push(message.data);
      else resize(message.cols, message.rows);
    }
  };
  globalThis.__TTY_WRITE = (bytes) => {
    post({ type: "tty", data: new Uint8Array(bytes) });
  };
  input((message) => {
    waiting.push(message);
    flush();
  });

  return flush;
}

/**
 * Runs the CLI bundle in the realm that calls this (a frame or a worker): sets what the shims read from the global object, captures the console, loads the bundle, and posts progress until the process exits, throws or runs out of time, then the outcome. Whatever file system the shims run on must be in place before the call.
 */
export async function runProcess({ scenario, post, files, input }: ProcessRun): Promise<void> {
  globalThis.__PROCESS_INIT = {
    argv: ["node", "/$bunfs/root/cli", ...scenario.args],
    env: scenario.env,
    cwd: scenario.cwd,
    ...(scenario.tty === undefined ? {} : { tty: scenario.tty }),
  };
  const terminal = scenario.tty === undefined ? undefined : connectTerminal(post, input);
  if (scenario.relays !== undefined) {
    globalThis.fetch = relayedFetch(globalThis.fetch.bind(globalThis), scenario.relays);
  }
  if (scenario.nodeHttpOrigin !== undefined) {
    globalThis.__NODE_HTTP_FETCH = nodeHttpFetch(
      globalThis.fetch,
      scenario.relays ?? {},
      scenario.nodeHttpOrigin,
    );
  }
  globalThis.__ASSETS = scenario.assets;
  const errors: string[] = [];
  const out: Output = { stdout: "", stderr: "" };
  globalThis.__OUT = out;
  for (const [method, stream] of CONSOLE_STREAMS) {
    const original = console[method].bind(console);
    console[method] = (...args: readonly unknown[]) => {
      out[stream] += `${consoleLine(args)}\n`;
      original(...args);
    };
  }
  const onExit = (value: unknown): boolean => {
    const code = exitOf(value);
    if (code === undefined) return false;
    globalThis.__EXIT = code;

    return true;
  };
  const filesNow = (): { files?: Record<string, string> } =>
    files === undefined ? {} : { files: files() };
  globalThis.addEventListener("unhandledrejection", (event) => {
    if (onExit(event)) event.preventDefault();
    else errors.push(`unhandledrejection: ${describeError(event.reason, REJECTION_LIMIT)}`);
  });
  globalThis.addEventListener("error", (event) => {
    if (onExit(event.error)) event.preventDefault();
    else errors.push(`error: ${describeError(event.error ?? event.message, REJECTION_LIMIT)}`);
  });
  const ticker = setInterval(() => {
    post({ type: "progress", out, ...filesNow() });
  }, PROGRESS_INTERVAL_MS);
  let loaded = true;
  try {
    // The bundle is not part of this source, so the bundler must leave the import alone.
    await import(/* @vite-ignore */ scenario.bundleUrl);
  } catch (error) {
    // A module that throws while it evaluates never started: nothing is left to run, so there is no time limit to wait out.
    loaded = onExit(error);
    if (!loaded) errors.push(`import: ${describeError(error, IMPORT_LIMIT)}`);
  }
  const limit = scenario.timeoutMs > 0 ? scenario.timeoutMs : FALLBACK_TIMEOUT_MS;
  const started = performance.now();
  await new Promise<void>((resolve) => {
    const poll = setInterval(() => {
      terminal?.();
      if (!loaded || globalThis.__EXIT !== undefined || performance.now() - started >= limit) {
        clearInterval(poll);
        resolve();
      }
    }, POLL_INTERVAL_MS);
  });
  await new Promise<void>((resolve) => {
    setTimeout(resolve, SETTLE_MS);
  });
  clearInterval(ticker);
  post({ type: "done", out, exit: globalThis.__EXIT ?? null, errors, ...filesNow() });
}
