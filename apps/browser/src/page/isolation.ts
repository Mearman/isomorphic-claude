import { RELAY_HEADER } from "claude-runtime/host/relay.ts";

/** Session storage key that guards against a reload loop if a browser still does not isolate after the service worker activates. */
const RELOAD_MARKER = "isomorphic-claude:coi-reload";

/** File name of the same-origin service worker that injects COOP/COEP headers on static hosts. */
const SERVICE_WORKER_FILE = "coi-serviceworker.js";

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

/** Options for {@link detectRelay}. */
export interface DetectRelayOptions {
  /** Base URL the page is served under; defaults to Vite's `BASE_URL`. */
  readonly base?: string;
  /** `fetch` implementation to probe with; defaults to `window.fetch`. */
  readonly fetcher?: typeof fetch;
}

/**
 * Checks whether the page's origin is served by the local page server (which sets `x-claude-relay: 1`), using a `HEAD` request to the base URL so static hosts answer 200 without logging a 4xx console error.
 */
export async function detectRelay(options: Readonly<DetectRelayOptions> = {}): Promise<boolean> {
  const { base = import.meta.env.BASE_URL, fetcher = window.fetch.bind(window) } = options;
  try {
    const response = await fetcher(basePrefix(base), { method: "HEAD", cache: "no-store" });

    return response.headers.get(RELAY_HEADER) === "1";
  } catch {
    return false;
  }
}
