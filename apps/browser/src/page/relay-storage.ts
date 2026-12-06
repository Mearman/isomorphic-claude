/** Local storage key holding the optional custom relay server URL across page reloads. */
export const RELAY_URL_STORAGE_KEY = "isomorphic-claude:relay-url";

/** Reads the persisted custom relay server URL from `localStorage`, returning an empty string when absent or unavailable. */
export function readStoredRelayUrl(): string {
  try {
    return globalThis.localStorage.getItem(RELAY_URL_STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

/** Persists or clears the custom relay server URL in `localStorage`, ignoring storage errors in restricted contexts. */
export function writeStoredRelayUrl(value: string): void {
  try {
    if (value === "") globalThis.localStorage.removeItem(RELAY_URL_STORAGE_KEY);
    else globalThis.localStorage.setItem(RELAY_URL_STORAGE_KEY, value);
  } catch {
    // Storage may be disabled or unavailable in private, sandboxed, or non-browser contexts.
  }
}
