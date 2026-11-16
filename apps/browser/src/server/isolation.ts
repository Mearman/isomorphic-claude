/** The headers that make a page cross-origin isolated, which the shim needs for SharedArrayBuffer: the server puts every one of them on every response it sends, whatever the route. */
export const ISOLATION_HEADERS: Readonly<Record<string, string>> = {
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-embedder-policy": "require-corp",
  "cross-origin-resource-policy": "same-origin",
};

/** Whether `name` (in any case) is one of the isolation headers, so a proxied reply cannot override them. */
export function isIsolationHeader(name: string): boolean {
  return name.toLowerCase() in ISOLATION_HEADERS;
}
