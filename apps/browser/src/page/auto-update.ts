import { useCallback, useEffect, useRef, useState } from "react";
import {
  APP_VERSION_FILE,
  appVersionSchema,
  buildKeyOf,
  isUpdateAvailable,
  type AppVersionInfo,
} from "./app-version.ts";

/** Session storage key that prevents a reload loop if a CDN or cache still serves the older HTML after reloading. */
export const UPDATE_RELOAD_MARKER = "isomorphic-claude:update-reload";

const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const UPDATE_INTERVAL_MINUTES = 5;
const FOCUS_THROTTLE_SECONDS = 30;

/** How often visible tabs check `app-version.json` in the background. */
export const DEFAULT_UPDATE_INTERVAL_MS =
  UPDATE_INTERVAL_MINUTES * SECONDS_PER_MINUTE * MS_PER_SECOND;

/** Minimum time between automatic visibility or online update checks. */
export const FOCUS_CHECK_THROTTLE_MS = FOCUS_THROTTLE_SECONDS * MS_PER_SECOND;

/** Maximum time to wait for a service worker registration update before reloading anyway. */
export const SW_UPDATE_TIMEOUT_MS = 1500;

/** Function that resolves with newer version metadata when a newer build is deployed, or `null` otherwise. */
export type UpdateChecker = () => Promise<AppVersionInfo | null>;

/** Normalises a configured base URL to end with a single slash, defaulting empty to `./`. */
function basePrefix(base: string): string {
  if (base === "") return "./";

  return base.endsWith("/") ? base : `${base}/`;
}

/** Returns `window.sessionStorage` when available and readable, otherwise `undefined`. */
function browserSessionStorage(): Storage | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    return window.sessionStorage;
  } catch {
    return undefined;
  }
}

/** Reads the recorded reload marker from session storage, returning `null` when unavailable. */
function readReloadMarker(storage: Pick<Storage, "getItem"> | undefined): string | null {
  try {
    return storage?.getItem(UPDATE_RELOAD_MARKER) ?? null;
  } catch {
    return null;
  }
}

/** Whether the browser has already reloaded once in an attempt to reach `targetKey`. */
export function hasReloadedForBuild(
  targetKey: string,
  storage: Pick<Storage, "getItem"> | undefined = browserSessionStorage(),
): boolean {
  return readReloadMarker(storage) === targetKey;
}

/** Clears the reload marker once the page is actually running the build that triggered the reload. */
export function clearStaleReloadMarker(
  current: Readonly<AppVersionInfo>,
  storage: Pick<Storage, "getItem" | "removeItem"> | undefined = browserSessionStorage(),
): void {
  try {
    if (storage?.getItem(UPDATE_RELOAD_MARKER) === buildKeyOf(current)) {
      storage.removeItem(UPDATE_RELOAD_MARKER);
    }
  } catch {
    // Storage may be disabled in private or sandboxed contexts.
  }
}

/** Options for {@link createUpdateChecker}. */
export interface UpdateCheckerOptions {
  /** Metadata bundled into the currently running page. */
  readonly current: AppVersionInfo;
  /** Base URL the page is served under; defaults to Vite's `BASE_URL`. */
  readonly base?: string;
  /** `fetch` implementation to poll with; defaults to `window.fetch`. */
  readonly fetcher?: typeof fetch;
  /** Clock provider for cache-busting query strings; defaults to `Date.now`. */
  readonly now?: () => number;
}

/** Creates an {@link UpdateChecker} that polls `<base>app-version.json` without using cached responses. */
export function createUpdateChecker(options: UpdateCheckerOptions): UpdateChecker {
  const {
    current,
    base = import.meta.env.BASE_URL,
    fetcher = typeof window !== "undefined" ? window.fetch.bind(window) : fetch,
    now = () => Date.now(),
  } = options;
  const endpoint = `${basePrefix(base)}${APP_VERSION_FILE}`;

  return async () => {
    try {
      const response = await fetcher(`${endpoint}?t=${String(now())}`, { cache: "no-store" });
      if (!response.ok) return null;
      const raw: unknown = await response.json();
      const parsed = appVersionSchema.safeParse(raw);
      if (!parsed.success) return null;

      return isUpdateAvailable(current, parsed.data) ? parsed.data : null;
    } catch {
      return null;
    }
  };
}

/** Minimal service worker container subset needed to refresh an active COOP/COEP service worker. */
export interface ServiceWorkerUpdater {
  readonly getRegistration: (
    scope?: string,
  ) => Promise<{ readonly update: () => Promise<unknown> } | undefined>;
}

/** Options for {@link applyAppUpdate}. */
export interface ApplyUpdateOptions {
  /** Base URL the page and any COOP/COEP service worker are scoped to; defaults to Vite's `BASE_URL`. */
  readonly base?: string;
  /** Target build key to record in session storage to prevent reload loops if stale HTML is served. */
  readonly targetKey?: string;
  /** Reload callback; defaults to `window.location.reload()`. */
  readonly reload?: () => void;
  /** Session storage override; defaults to `window.sessionStorage`. */
  readonly storage?: Pick<Storage, "setItem">;
  /** Service worker container override; defaults to `navigator.serviceWorker` when available. */
  readonly serviceWorker?: ServiceWorkerUpdater | null;
  /** Maximum milliseconds to wait for service worker update; defaults to {@link SW_UPDATE_TIMEOUT_MS}. */
  readonly swTimeoutMs?: number;
}

/** Updates any registered service worker under the page scope within a bounded timeout, marks the target build, and reloads the page. */
export async function applyAppUpdate(options: ApplyUpdateOptions = {}): Promise<void> {
  const {
    base = import.meta.env.BASE_URL,
    targetKey,
    reload = () => {
      window.location.reload();
    },
    storage = browserSessionStorage(),
    serviceWorker = typeof navigator !== "undefined" && "serviceWorker" in navigator
      ? navigator.serviceWorker
      : null,
    swTimeoutMs = SW_UPDATE_TIMEOUT_MS,
  } = options;

  if (targetKey !== undefined) {
    try {
      storage?.setItem(UPDATE_RELOAD_MARKER, targetKey);
    } catch {
      // Storage may be disabled in private or sandboxed contexts.
    }
  }

  if (serviceWorker !== null) {
    const scope = basePrefix(base);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const updateTask = serviceWorker
        .getRegistration(scope)
        .then(async (registration) => registration?.update());
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, swTimeoutMs);
      });
      await Promise.race([updateTask, timeout]);
    } catch {
      // Ignore service worker update failures and proceed with reloading.
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  reload();
}

/** Options for {@link useAutoUpdate}. */
export interface AutoUpdateOptions {
  /** Version metadata embedded in this build, or `undefined` when disabled (such as in isolated tests). */
  readonly current: Readonly<AppVersionInfo> | undefined;
  /** Checker invoked periodically and on page resume/preload errors. */
  readonly check: UpdateChecker | undefined;
  /** Whether the tab is currently idle and clean enough to reload automatically without losing state or secrets. */
  readonly safeToAutoReload: boolean;
  /** Invoked to apply an update automatically when `safeToAutoReload` holds. */
  readonly apply: (target: Readonly<AppVersionInfo>) => void;
  /** Interval in milliseconds between background checks; defaults to {@link DEFAULT_UPDATE_INTERVAL_MS}. */
  readonly intervalMs?: number;
  /** Throttle in milliseconds between visibility/online checks; defaults to {@link FOCUS_CHECK_THROTTLE_MS}. */
  readonly throttleMs?: number;
  /** Clock provider for throttling; defaults to `Date.now`. */
  readonly now?: () => number;
  /** Session storage override for reload-loop detection; defaults to `window.sessionStorage`. */
  readonly storage?: Pick<Storage, "getItem" | "removeItem">;
}

const defaultNow = (): number => Date.now();

/**
 * Watches for deployed updates via {@link AutoUpdateOptions.check}.
 * When an update is detected on a clean idle tab (and has not already reloaded for that build), applies it automatically; otherwise returns the newer metadata so the UI can offer a manual reload.
 */
export function useAutoUpdate(options: AutoUpdateOptions): AppVersionInfo | null {
  const {
    current,
    check,
    safeToAutoReload,
    apply,
    intervalMs = DEFAULT_UPDATE_INTERVAL_MS,
    throttleMs = FOCUS_CHECK_THROTTLE_MS,
    now = defaultNow,
    storage,
  } = options;

  const [available, setAvailable] = useState<AppVersionInfo | null>(null);
  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const lastCheckedAtRef = useRef<number | null>(null);
  const autoAppliedKeyRef = useRef<string | null>(null);
  const applyRef = useRef(apply);
  applyRef.current = apply;
  const checkRef = useRef(check);
  checkRef.current = check;
  const nowRef = useRef(now);
  nowRef.current = now;
  const hasChecker = check !== undefined;

  useEffect(() => {
    mountedRef.current = true;

    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (current !== undefined) clearStaleReloadMarker(current, storage);
  }, [current, storage]);

  const runCheck = useCallback(
    (force: boolean) => {
      const checker = checkRef.current;
      if (checker === undefined || inFlightRef.current) return;
      const timestamp = nowRef.current();
      if (
        !force &&
        lastCheckedAtRef.current !== null &&
        timestamp - lastCheckedAtRef.current < throttleMs
      ) {
        return;
      }
      inFlightRef.current = true;
      lastCheckedAtRef.current = timestamp;
      void Promise.resolve(checker())
        .then((next) => {
          if (mountedRef.current && next !== null) setAvailable(next);
        })
        .catch(() => undefined)
        .finally(() => {
          inFlightRef.current = false;
        });
    },
    [throttleMs],
  );

  useEffect(() => {
    if (!hasChecker) return undefined;
    let active = true;
    const trigger = (force: boolean): void => {
      if (!active) return;
      runCheck(force);
    };

    trigger(true);

    const interval = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      trigger(false);
    }, intervalMs);

    const onVisibilityChange = (): void => {
      if (document.visibilityState === "visible") trigger(false);
    };
    const onOnline = (): void => {
      trigger(false);
    };
    const onPreloadError = (): void => {
      trigger(true);
    };

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("online", onOnline);
      window.addEventListener("vite:preloadError", onPreloadError);
    }

    return () => {
      active = false;
      clearInterval(interval);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("online", onOnline);
        window.removeEventListener("vite:preloadError", onPreloadError);
      }
    };
  }, [hasChecker, intervalMs, runCheck]);

  useEffect(() => {
    if (available === null || !safeToAutoReload) return;
    const key = buildKeyOf(available);
    if (autoAppliedKeyRef.current === key || hasReloadedForBuild(key, storage)) return;
    autoAppliedKeyRef.current = key;
    applyRef.current(available);
  }, [available, safeToAutoReload, storage]);

  return available;
}
