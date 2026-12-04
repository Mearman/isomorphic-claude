// Adds cross-origin isolation headers (COOP/COEP/CORP) to same-origin responses on static hosts such as GitHub Pages so SharedArrayBuffer works in workers. Cross-origin requests (such as npm registry downloads and Anthropic API calls) bypass this handler untouched.

/** Minimal structural view of a ServiceWorker `ExtendableEvent`. */
interface ExtendableEventLike extends Event {
  readonly waitUntil: (promise: Readonly<Promise<unknown>>) => void;
}

/** Minimal structural view of a ServiceWorker `FetchEvent`. */
interface FetchEventLike extends ExtendableEventLike {
  readonly request: Request;
  readonly respondWith: (response: Response | Promise<Response>) => void;
}

/** Type guard for an `ExtendableEvent` delivered to a service worker listener. */
function isExtendableEvent(event: Event): event is ExtendableEventLike {
  return typeof Reflect.get(event, "waitUntil") === "function";
}

/** Type guard for a `FetchEvent` delivered to a service worker listener. */
function isFetchEvent(event: Event): event is FetchEventLike {
  return (
    isExtendableEvent(event) &&
    Reflect.get(event, "request") instanceof Request &&
    typeof Reflect.get(event, "respondWith") === "function"
  );
}

/** Calls `self.skipWaiting()` when present on the service worker global scope. */
function skipWaitingNow(): void {
  const skipWaiting: unknown = Reflect.get(globalThis, "skipWaiting");
  if (typeof skipWaiting === "function") void Reflect.apply(skipWaiting, globalThis, []);
}

/** Calls `self.clients.claim()` when present on the service worker global scope. */
async function claimClients(): Promise<unknown> {
  const clients: unknown = Reflect.get(globalThis, "clients");
  if (typeof clients === "object" && clients !== null) {
    const claim: unknown = Reflect.get(clients, "claim");
    if (typeof claim === "function") return Promise.resolve(Reflect.apply(claim, clients, []));
  }

  return Promise.resolve();
}

globalThis.addEventListener("install", () => {
  skipWaitingNow();
});

globalThis.addEventListener("activate", (event) => {
  if (isExtendableEvent(event)) event.waitUntil(claimClients());
});

globalThis.addEventListener("fetch", (event) => {
  if (!isFetchEvent(event)) return;
  const { request } = event;
  if (request.cache === "only-if-cached" && request.mode !== "same-origin") return;
  if (new URL(request.url).origin !== globalThis.location.origin) return;

  event.respondWith(
    fetch(request).then((response) => {
      if (response.status === 0) return response;
      const headers = new Headers(response.headers);
      headers.set("Cross-Origin-Opener-Policy", "same-origin");
      headers.set("Cross-Origin-Embedder-Policy", "require-corp");
      headers.set("Cross-Origin-Resource-Policy", "same-origin");

      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }),
  );
});
