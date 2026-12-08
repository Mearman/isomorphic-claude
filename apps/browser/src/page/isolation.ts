import { RELAY_HEADER, RELAY_MODE_LOCAL, RELAY_MODE_REMOTE } from "claude-runtime/host/relay.ts";

/** Session storage key that guards against a reload loop if a browser still does not isolate after the service worker activates. */
const RELOAD_MARKER = "isomorphic-claude:coi-reload";

/** File name of the same-origin service worker that injects COOP/COEP headers on static hosts. */
const SERVICE_WORKER_FILE = "coi-serviceworker.js";
const CONTROLLER_WAIT_MS = 5000;
const REGISTER_BUNFS_TIMEOUT_MS = 15_000;

/** Normalises a configured base URL to end with a single slash, defaulting empty to `./`. */
function basePrefix(base: string): string {
  if (base === "") return "./";

  return base.endsWith("/") ? base : `${base}/`;
}

/** Reads the reload guard marker from session storage, returning null when storage is unavailable. */
function readReloadMarker(storage: Pick<Storage, "getItem"> | undefined): string | null {
  try {
    return storage?.getItem(RELOAD_MARKER) ?? null;
  } catch {
    return null;
  }
}

/** Writes or clears the reload guard marker, ignoring storage errors in restricted contexts. */
function writeReloadMarker(
  storage: Pick<Storage, "setItem" | "removeItem"> | undefined,
  value: string | null,
): void {
  try {
    if (value === null) storage?.removeItem(RELOAD_MARKER);
    else storage?.setItem(RELOAD_MARKER, value);
  } catch {
    // Storage may be disabled in private or sandboxed contexts.
  }
}

/** Resolves once `registration` has an active worker, or rejects if the installing worker becomes redundant. */
async function waitUntilActive(registration: Readonly<ServiceWorkerRegistration>): Promise<void> {
  if (registration.active !== null) return;
  const worker = registration.installing ?? registration.waiting;
  if (worker === null) return;

  await new Promise<void>((resolve, reject) => {
    const onStateChange = (): void => {
      if (worker.state === "activated") {
        worker.removeEventListener("statechange", onStateChange);
        resolve();
      } else if (worker.state === "redundant") {
        worker.removeEventListener("statechange", onStateChange);
        reject(new Error("cross-origin isolation service worker became redundant"));
      }
    };
    worker.addEventListener("statechange", onStateChange);
    onStateChange();
  });
}

/** Options for {@link ensureCrossOriginIsolation}. */
export interface IsolationOptions {
  /** Base URL the page is served under; defaults to Vite's `BASE_URL`. */
  readonly base?: string;
  /** Reload callback; defaults to reloading `window.location`. */
  readonly reload?: () => void;
}

/**
 * Ensures cross-origin isolation (`SharedArrayBuffer`) on static hosts such as GitHub Pages that cannot send COOP/COEP headers.
 * Does nothing when the server already sent isolation headers (`window.crossOriginIsolated` is true), in insecure contexts, when service workers are unavailable, or when a reload has already been attempted for this URL.
 * @returns `true` if a reload has been triggered so the caller should stop booting, `false` otherwise.
 */
export async function ensureCrossOriginIsolation(
  options: Readonly<IsolationOptions> = {},
): Promise<boolean> {
  const {
    base = import.meta.env.BASE_URL,
    reload = () => {
      window.location.reload();
    },
  } = options;

  if (window.crossOriginIsolated) {
    writeReloadMarker(window.sessionStorage, null);

    return false;
  }
  if (!window.isSecureContext || !("serviceWorker" in navigator)) return false;
  if (navigator.serviceWorker.controller !== null) return false;
  if (readReloadMarker(window.sessionStorage) === window.location.href) return false;

  const scope = basePrefix(base);
  try {
    const registration = await navigator.serviceWorker.register(`${scope}${SERVICE_WORKER_FILE}`, {
      scope,
    });
    await waitUntilActive(registration);
    writeReloadMarker(window.sessionStorage, window.location.href);
    reload();

    return true;
  } catch {
    return false;
  }
}

/** Resolves the configured Vite base URL against the current document origin. */
export function pageBaseUrl(base: string = import.meta.env.BASE_URL): string {
  return new URL(basePrefix(base), window.location.href).href;
}

/** Options for {@link ensureChunkServiceWorker}. */
export interface ChunkServiceWorkerOptions {
  /** Base URL the page is served under; defaults to Vite's `BASE_URL`. */
  readonly base?: string;
  /** Maximum milliseconds to wait for `controllerchange`; defaults to 5000. */
  readonly timeoutMs?: number;
}

/**
 * Registers and activates `coi-serviceworker.js` without reloading the page so multi-chunk `/__bunfs__/<key>/...` ESM modules can be served on demand even on servers that already set COOP/COEP headers. Returns `null` when Service Workers are unavailable or activation fails.
 */
export async function ensureChunkServiceWorker(
  options: Readonly<ChunkServiceWorkerOptions> = {},
): Promise<ServiceWorker | null> {
  if (!window.isSecureContext || !("serviceWorker" in navigator)) return null;
  const { base = import.meta.env.BASE_URL, timeoutMs = CONTROLLER_WAIT_MS } = options;
  const scope = basePrefix(base);
  try {
    const registration = await navigator.serviceWorker.register(`${scope}${SERVICE_WORKER_FILE}`, {
      scope,
    });
    await waitUntilActive(registration);
    if (navigator.serviceWorker.controller === null) {
      await new Promise<void>((resolve) => {
        let stop = (): void => undefined;
        const timer = setTimeout(() => {
          stop();
          resolve();
        }, timeoutMs);
        const onControllerChange = (): void => {
          clearTimeout(timer);
          resolve();
        };
        stop = () => {
          navigator.serviceWorker.removeEventListener("controllerchange", onControllerChange);
        };
        navigator.serviceWorker.addEventListener("controllerchange", onControllerChange, {
          once: true,
        });
      });
    }

    return navigator.serviceWorker.controller ?? registration.active;
  } catch {
    return null;
  }
}

/** Payload for {@link registerBunfsWithWorker}. */
export interface RegisterBunfsOptions {
  readonly key: string;
  readonly binary?: Uint8Array;
  readonly timeoutMs?: number;
}

/** Sends a one-shot MessageChannel command to a Service Worker and resolves when it replies `{ ok: true }`. */
async function sendWorkerCommand(
  worker: Readonly<ServiceWorker>,
  options: Readonly<{
    readonly message: Readonly<Record<string, unknown>>;
    readonly timeoutMs: number;
    readonly timeoutMessage: string;
    readonly refusalMessage: string;
  }>,
): Promise<void> {
  const { message, timeoutMs, timeoutMessage, refusalMessage } = options;
  const channel = new MessageChannel();

  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      channel.port1.close();
      reject(new Error(timeoutMessage));
    }, timeoutMs);

    channel.port1.addEventListener(
      "message",
      (event: MessageEvent<unknown>) => {
        clearTimeout(timer);
        channel.port1.close();
        const data: unknown = event.data;
        if (typeof data === "object" && data !== null && Reflect.get(data, "ok") === true) {
          resolve();

          return;
        }
        const error: unknown =
          typeof data === "object" && data !== null ? Reflect.get(data, "error") : undefined;
        reject(new Error(typeof error === "string" ? error : refusalMessage));
      },
      { once: true },
    );
    channel.port1.start();
    worker.postMessage(message, [channel.port2]);
  });
}

/**
 * Instructs the active Service Worker to index one Bun binary (from OPFS `<key>.bin` or supplied bytes) before importing `/__bunfs__/<key>/__entry__.js`.
 */
export async function registerBunfsWithWorker(
  worker: Readonly<ServiceWorker>,
  options: Readonly<RegisterBunfsOptions>,
): Promise<void> {
  const { key, binary, timeoutMs = REGISTER_BUNFS_TIMEOUT_MS } = options;

  return sendWorkerCommand(worker, {
    message: {
      type: "register-bunfs",
      key,
      ...(binary === undefined ? {} : { binary }),
    },
    timeoutMs,
    timeoutMessage: "timed out waiting for service worker to mount Claude Code modules",
    refusalMessage: "service worker refused to mount Claude Code",
  });
}

/** Options for {@link clearBunfsInWorker}. */
export interface ClearBunfsOptions {
  /** Service Worker to notify; defaults to the active controller or registration worker when available. */
  readonly worker?: Readonly<ServiceWorker> | null;
  /** Maximum milliseconds to wait for confirmation; defaults to 5000. */
  readonly timeoutMs?: number;
}

/**
 * Instructs the active Service Worker to clear any mounted `/__bunfs__/` releases from memory so cleared caches are not served stale. Resolves immediately when no Service Worker is active.
 */
export async function clearBunfsInWorker(options: Readonly<ClearBunfsOptions> = {}): Promise<void> {
  const { timeoutMs = CONTROLLER_WAIT_MS } = options;
  let worker = options.worker;
  if (worker === undefined) {
    if (
      typeof window === "undefined" ||
      !window.isSecureContext ||
      !("serviceWorker" in navigator)
    ) {
      return;
    }
    const container = navigator.serviceWorker;
    worker =
      container.controller ??
      (typeof Reflect.get(container, "getRegistration") === "function"
        ? ((await container.getRegistration().catch(() => undefined))?.active ?? null)
        : null);
  }
  if (worker === null) return;

  await sendWorkerCommand(worker, {
    message: { type: "clear-bunfs" },
    timeoutMs,
    timeoutMessage: "timed out waiting for service worker to clear mounted Claude Code modules",
    refusalMessage: "service worker refused to clear mounted Claude Code modules",
  });
}

/** Options for {@link detectRelay}. */
export interface DetectRelayOptions {
  /** Base URL the page is served under; defaults to Vite's `BASE_URL`. */
  readonly base?: string;
  /** `fetch` implementation to probe with; defaults to `window.fetch`. */
  readonly fetcher?: typeof fetch;
}

/** Server relay and loopback gateway capabilities advertised on `x-claude-relay`. */
export interface RelayCapabilities {
  readonly hasRelay: boolean;
  readonly hasGateway: boolean;
}

/**
 * Probes the page's origin with a `HEAD` request to detect whether it exposes an Anthropic `/relay` proxy and whether local `/gw` loopback gateways are available.
 */
export async function detectRelayCapabilities(
  options: Readonly<DetectRelayOptions> = {},
): Promise<RelayCapabilities> {
  const { base = import.meta.env.BASE_URL, fetcher = window.fetch.bind(window) } = options;
  try {
    const response = await fetcher(basePrefix(base), { method: "HEAD", cache: "no-store" });
    const mode = response.headers.get(RELAY_HEADER);
    if (mode === RELAY_MODE_LOCAL) return { hasRelay: true, hasGateway: true };
    if (mode === RELAY_MODE_REMOTE) return { hasRelay: true, hasGateway: false };

    return { hasRelay: false, hasGateway: false };
  } catch {
    return { hasRelay: false, hasGateway: false };
  }
}

/**
 * Checks whether the page's origin serves any `/relay` endpoint (either local `"1"` or hosted `"remote"`), using a `HEAD` request to the base URL so static hosts answer 200 without logging a 4xx console error.
 */
export async function detectRelay(options: Readonly<DetectRelayOptions> = {}): Promise<boolean> {
  return (await detectRelayCapabilities(options)).hasRelay;
}
