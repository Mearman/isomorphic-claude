import { CellSegmenter } from "node-shims/bun/cell-segmenter.ts";
import { installVmInterpreter } from "node-shims/interpreter/install.ts";
import { exitOf, consoleLine, describeError } from "./dump.ts";
import {
  bridgeMessageSchema,
  fromBase64,
  toBase64,
  type BridgeMessage,
} from "../host/loopback-bridge.ts";
import {
  DIRECT_BROWSER_ACCESS_HEADER,
  isAnthropicHost,
  RELAY_REDIRECT,
  RELAYED_LOCATION,
  relayAddress,
} from "../host/relay.ts";
import {
  CLI_EXECUTABLE,
  type FrameMessage,
  type Output,
  type Scenario,
  type TerminalInput,
} from "../host/protocol.ts";
import type { AsyncNet } from "providers-contract/provider.ts";
import { machineFetch } from "node-shims/shims/machine-fetch.ts";
import { machineWebSocket } from "node-shims/shims/machine-websocket.ts";

declare global {
  /** Bun's embedded text assets of the bundle, keyed by their `/$bunfs/` id, read by the bundle's `require` and `node:fs`. */
  var __ASSETS: unknown;
  /** Base64-encoded embedded binary assets of the bundle, keyed by their `/$bunfs/` id, read by `node:fs`. */
  var __BINARY_ASSETS: unknown;
  /** Host callback invoked when a process spawns `BROWSER_OPENER` to open a browser URL. */
  var __OPEN_URL: ((url: string) => void) | undefined;
}

/** How often progress goes to the page. */
const PROGRESS_INTERVAL_MS = 500;
/** How often the runner checks for an exit. */
const POLL_INTERVAL_MS = 100;
/** Time allowed after the exit for the last output to be written. */
const SETTLE_MS = 200;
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
  /** The sign-in files the process holds (see `host/held.ts`), read once when it ends; none for a run that holds none. */
  readonly held: (() => Record<string, string>) | undefined;
  /** Subscribes to what the page sends the process's standard input; read only when the scenario has a terminal or open input. */
  readonly input: (deliver: (message: TerminalInput) => void) => void;
  /** The connections of the process's machine, when it makes connections of its own (a sandbox agent started with `--allow-net`): the CLI's requests to any origin but the page's then leave from that machine, and the page server's host relay carries none of them. */
  readonly machineNet?: AsyncNet;
}

/**
 * A `fetch` that sends a request for `origin` (the page's own: its gateway relay and the services it serves) with `local`, and every other request with `remote`.
 * @param local - The realm's own `fetch`.
 * @param remote - The `fetch` the machine carries out.
 * @param origin - The page's origin.
 */
export function splitFetch(
  local: typeof fetch,
  remote: typeof fetch,
  origin: string,
): typeof fetch {
  return async (input, init) => {
    const asked = input instanceof Request ? input.url : String(input);

    return new URL(asked, origin).origin === origin ? local(input, init) : remote(input, init);
  };
}

/** Whether `address` targets the page's own WebSocket origin, returning false if `address` is malformed so `remote` can reject it. */
function isLocalWebSocketUrl(address: unknown, wsOrigin: string): boolean {
  try {
    return new URL(String(address), wsOrigin).origin === wsOrigin;
  } catch {
    return false;
  }
}

/**
 * A `WebSocket` constructor that sends connections for `origin` (the page's own: its agent relay and loopback bridge) through `local`, and every other connection (such as an IDE extension on the machine's loopback) through `remote`.
 * @param local - The realm's own `WebSocket`.
 * @param remote - The `WebSocket` the machine carries out.
 * @param origin - The page's HTTP or HTTPS origin.
 */
export function splitWebSocket(
  local: typeof WebSocket,
  remote: typeof WebSocket,
  origin: string,
): typeof WebSocket {
  const wsOrigin = origin.replace(/^http/u, "ws");

  return new Proxy(remote, {
    construct(_target, args: readonly unknown[]) {
      const [address] = args;
      const target = isLocalWebSocketUrl(address, wsOrigin) ? local : remote;
      const made: unknown = Reflect.construct(target, args);
      if (typeof made !== "object" || made === null) {
        throw new TypeError("WebSocket constructor did not return an object");
      }

      return made;
    },
  });
}

/**
 * A `fetch` that sends every request `relayAddress` gives a relay address for (an `http` or `https` address on another origin than the relay's) to that address instead, keeping the request, and passes every other request on unchanged. A request that names a proxy (Bun's `proxy` option, which Claude Code sets from `HTTPS_PROXY` and `HTTP_PROXY`) is refused with the error of a proxy that cannot be reached, since the page has no connection of its own to open to a proxy, and sending the request around it would hide the setting.
 * @param fetcher - The `fetch` that makes the requests.
 * @param relay - The page server's host relay, such as `http://127.0.0.1:18795/relay`.
 */
export function relayedFetch(fetcher: typeof fetch, relay: string): typeof fetch {
  return async (input, init) => {
    const proxy: unknown = init === undefined ? undefined : Reflect.get(init, "proxy");
    if (typeof proxy === "string" && proxy !== "") {
      throw new TypeError(
        `fetch failed: cannot connect to the proxy ${proxy}: the page reaches hosts only through the page server's relay`,
      );
    }
    const asked = input instanceof Request ? input.url : String(input);
    const address = relayAddress(relay, asked);
    if (address === undefined) return fetcher(input, init);

    return fetcher(input instanceof Request ? new Request(address, input) : address, init);
  };
}

/**
 * A `fetch` for static hosting with no page server relay: adds `anthropic-dangerous-direct-browser-access: true` to requests for Anthropic hosts so the browser receives CORS headers, and passes every other request on unchanged.
 * @param fetcher - The `fetch` that makes the requests.
 */
export function directBrowserFetch(fetcher: typeof fetch): typeof fetch {
  return async (input, init) => {
    const asked = input instanceof Request ? input.url : String(input);
    let url: URL;
    try {
      url = new URL(asked);
    } catch {
      return fetcher(input, init);
    }
    if ((url.protocol !== "https:" && url.protocol !== "http:") || !isAnthropicHost(url.hostname)) {
      return fetcher(input, init);
    }
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    headers.set(DIRECT_BROWSER_ACCESS_HEADER, "true");

    return fetcher(input, { ...init, headers });
  };
}

/**
 * The `fetch` that Node's http and https client of the shims sends with: `fetcher` (the run's relayed fetch), asking the relay for a redirect as a reply of its own and putting its location back, because Node's client must see a redirect unfollowed and the browser's fetch would follow one.
 * @param fetcher - The `fetch` the requests are made with, the run's relay already applied.
 */
export function nodeHttpFetch(fetcher: typeof fetch): typeof fetch {
  return async (input, init) => {
    const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
    headers.set(RELAY_REDIRECT, "manual");
    const response = await fetcher(input, { ...init, headers });
    const location = response.headers.get(RELAYED_LOCATION);
    if (location === null) return response;
    const restored = new Headers(response.headers);
    restored.delete(RELAYED_LOCATION);
    restored.set("location", location);

    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: restored,
    });
  };
}

/** A message's text read as JSON, or undefined when it is not JSON, which the bridge ignores as it ignores any message it does not know. */
function jsonOf(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The part of a loopback connection's end the bridge drives: what the process's own sockets offer. */
export interface BridgedEnd {
  on: (event: "data" | "end", listener: (chunk: Uint8Array) => void) => unknown;
  write: (chunk: Uint8Array) => unknown;
  end: () => unknown;
}

/**
 * Opens the page server's bridge for one port the process listens on (see `loopback-bridge.ts`) and carries each connection the server accepts there to the process's listener, which `open` connects to. Returns the way to close the bridge, which the listener calls when it stops.
 * @param address - The bridge's WebSocket address for the port.
 * @param open - Connects to the process's listener on the port; undefined once nothing listens there.
 */
export function bridgePort(address: string, open: () => BridgedEnd | undefined): () => void {
  const socket = new WebSocket(address);
  const ends = new Map<number, BridgedEnd>();
  const send = (message: Readonly<BridgeMessage>): void => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  };
  socket.addEventListener("message", (event) => {
    if (typeof event.data !== "string") return;
    const parsed = bridgeMessageSchema.safeParse(jsonOf(event.data));
    if (!parsed.success) return;
    const message = parsed.data;
    if (message.type === "open") {
      const end = open();
      if (end === undefined) {
        send({ type: "end", id: message.id });

        return;
      }
      ends.set(message.id, end);
      end.on("data", (chunk) => {
        send({ type: "data", id: message.id, data: toBase64(chunk) });
      });
      end.on("end", () => {
        send({ type: "end", id: message.id });
        ends.delete(message.id);
      });

      return;
    }
    const end = ends.get(message.id);
    if (message.type === "data") end?.write(fromBase64(message.data));
    else end?.end();
  });

  return () => {
    socket.close();
  };
}

/**
 * Joins the process's standard input to the page: what the page sends reaches it, and an end closes it. Input sent before the shims have made standard input waits for it, as does all of it until the shims' terminal hooks exist when the process has a terminal. Returns a function that hands over any that is waiting.
 */
export function connectInput(input: ProcessRun["input"], terminal: boolean): () => void {
  const waiting: TerminalInput[] = [];
  const flush = (): void => {
    const push = globalThis.__STDIN_PUSH;
    const resize = globalThis.__TTY_RESIZE;
    const end = globalThis.__STDIN_END;
    if (push === undefined || (terminal ? resize === undefined : end === undefined)) return;
    for (const message of waiting.splice(0)) {
      if (message.type === "input") push(message.data);
      else if (message.type === "resize") resize?.(message.cols, message.rows);
      else end?.();
    }
  };
  input((message) => {
    waiting.push(message);
    flush();
  });

  return flush;
}

/**
 * Runs the CLI bundle in the realm that calls this (a frame or a worker): sets what the shims read from the global object, captures the console, loads the bundle, and posts progress until the process exits, throws or runs out of the time the scenario gives it (never, when it gives none), then the outcome. Whatever file system the shims run on must be in place before the call.
 */
export async function runProcess({
  scenario,
  post,
  files,
  held,
  input,
  machineNet,
}: ProcessRun): Promise<void> {
  globalThis.__PROCESS_INIT = {
    argv: ["node", "/$bunfs/root/cli", ...scenario.args],
    execPath: CLI_EXECUTABLE,
    embeddedPrograms: ["rg"],
    env: scenario.env,
    cwd: scenario.cwd,
    ...(scenario.tty === undefined ? {} : { tty: scenario.tty }),
    ...(scenario.tty === undefined && scenario.stdin === "open" ? { stdin: "open" as const } : {}),
  };
  globalThis.__BUN_INIT = {
    isStandaloneExecutable: true,
    ant: { CellSegmenter },
  };
  if (scenario.tty !== undefined) {
    globalThis.__TTY_WRITE = (bytes) => {
      post({ type: "tty", data: new Uint8Array(bytes) });
    };
  }
  globalThis.__OPEN_URL = (url) => {
    post({ type: "open-url", url });
  };
  const flushInput =
    scenario.tty === undefined && scenario.stdin !== "open"
      ? undefined
      : connectInput(input, scenario.tty !== undefined);
  if (machineNet !== undefined) {
    // The machine's own exchanges never follow a redirect unasked, so Node's client gets one unfollowed without the relay's help.
    globalThis.fetch = splitFetch(
      globalThis.fetch.bind(globalThis),
      machineFetch(machineNet),
      globalThis.location.origin,
    );
    globalThis.__NODE_HTTP_FETCH = globalThis.fetch;
    globalThis.WebSocket = splitWebSocket(
      globalThis.WebSocket,
      machineWebSocket(machineNet),
      globalThis.location.origin,
    );
  } else if (scenario.relay !== undefined) {
    globalThis.fetch = relayedFetch(globalThis.fetch.bind(globalThis), scenario.relay);
    globalThis.__NODE_HTTP_FETCH = nodeHttpFetch(globalThis.fetch);
  } else {
    globalThis.fetch = directBrowserFetch(globalThis.fetch.bind(globalThis));
    globalThis.__NODE_HTTP_FETCH = globalThis.fetch;
  }
  if (scenario.loopback !== undefined) {
    const base = scenario.loopback;
    globalThis.__LOOPBACK_EXPOSE = (port, open) => bridgePort(`${base}/${String(port)}`, open);
  }
  globalThis.__ASSETS = scenario.assets;
  globalThis.__BINARY_ASSETS = scenario.binaryAssets;
  const errors: string[] = [];
  const out: Output = { stdout: "", stderr: "" };
  globalThis.__OUT = out;
  for (const [method, stream] of CONSOLE_STREAMS) {
    const original = console[method].bind(console);
    console[method] = (...args: readonly unknown[]) => {
      // Nothing the process logs after its exit is seen, as in Node, where nothing runs then.
      if (globalThis.__EXIT !== undefined) return;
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
    // The `vm` shim's contexts run in this interpreter, and its calls are synchronous, so it is loaded before the program is.
    await installVmInterpreter();
    // The bundle is not part of this source, so the bundler must leave the import alone.
    await import(/* @vite-ignore */ scenario.bundleUrl);
  } catch (error) {
    // A module that throws while it evaluates never started: nothing is left to run, so there is no time limit to wait out.
    loaded = onExit(error);
    if (!loaded) errors.push(`import: ${describeError(error, IMPORT_LIMIT)}`);
  }
  const limit = scenario.timeoutMs ?? Number.POSITIVE_INFINITY;
  const started = performance.now();
  await new Promise<void>((resolve) => {
    const poll = setInterval(() => {
      flushInput?.();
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
  post({
    type: "done",
    out,
    exit: globalThis.__EXIT ?? null,
    errors,
    ...filesNow(),
    ...(held === undefined ? {} : { held: held() }),
  });
}
