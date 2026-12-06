// Adds cross-origin isolation headers (COOP/COEP/CORP) to same-origin responses on static hosts and serves multi-chunk Claude Code ESM modules on demand from `/__bunfs__/<key>/...` via `es-module-lexer` without running `esbuild-wasm`.

import { extractBunGraph, type BunModule } from "claude-runtime/build/bun-extract.ts";
import { BINARY_ASSET_PATTERN, TEXT_ASSET_PATTERN } from "claude-runtime/build/embedded-assets.ts";
import { DOWNLOAD_CACHE_DIRECTORY } from "claude-runtime/latest/cache.ts";
import {
  BUNFS_EXTENSIONS,
  bunfsSubpath,
  createCycleSafeHoistDecider,
  initChunkLexer,
  renderAssetModule,
  renderShimModule,
  rewriteChunkModule,
} from "claude-runtime/latest/chunk-rewrite.ts";

const BUNFS_PREFIX = "/$bunfs/";
const SHIM_SEGMENT = "__shim__/";
const SHIM_SUFFIX = ".js";
const ENTRY_FILE = "__entry__.js";
const SHIM_PRELUDE_FILE = "shim-prelude.js";
const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const HTTP_SERVER_ERROR = 500;
const PASSTHROUGH_PREFIXES = ["relay/", "gw/", "loopback/", "agent/"] as const;

/** Minimal structural view of a ServiceWorker `ExtendableEvent`. */
interface ExtendableEventLike extends Event {
  readonly waitUntil: (promise: Readonly<Promise<unknown>>) => void;
}

/** Minimal structural view of a ServiceWorker `FetchEvent`. */
interface FetchEventLike extends ExtendableEventLike {
  readonly request: Request;
  readonly respondWith: (response: Response | Promise<Response>) => void;
}

interface MessagePortLike {
  readonly postMessage: (message: unknown) => void;
}

interface MessageEventLike extends ExtendableEventLike {
  readonly data: unknown;
  readonly ports: readonly MessagePortLike[];
}

interface MountedRelease {
  readonly entrySubpath: string;
  readonly modules: ReadonlyMap<string, BunModule>;
  readonly knownModules: ReadonlySet<string>;
  readonly knownEsmModules: ReadonlySet<string>;
  readonly shouldHoistRequire: (
    fromModule: string,
    targetModule: string,
    topLevel: boolean,
  ) => boolean;
  readonly rewritten: Map<string, string>;
}

const mountedReleases = new Map<string, Promise<MountedRelease>>();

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

/** Type guard for a `MessageEvent` delivered to the service worker. */
function isMessageEvent(event: Event): event is MessageEventLike {
  return (
    isExtendableEvent(event) &&
    Reflect.has(event, "data") &&
    Array.isArray(Reflect.get(event, "ports"))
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

/** Returns the service worker's scope pathname, always ending with `/`. */
function scopePathname(): string {
  const registration: unknown = Reflect.get(globalThis, "registration");
  const rawScope: unknown =
    typeof registration === "object" && registration !== null
      ? Reflect.get(registration, "scope")
      : undefined;
  if (typeof rawScope === "string") {
    const pathname = new URL(rawScope).pathname;

    return pathname.endsWith("/") ? pathname : `${pathname}/`;
  }
  const pathname = globalThis.location.pathname.replace(/[^/]*$/u, "");

  return pathname.endsWith("/") ? pathname : `${pathname}/`;
}

/** Returns cloned headers with COOP/COEP/CORP set as required for cross-origin isolation. */
function withIsolationHeaders(headers: Readonly<Headers>): Headers {
  const next = new Headers(headers);
  next.set("Cross-Origin-Opener-Policy", "same-origin");
  next.set("Cross-Origin-Embedder-Policy", "require-corp");
  next.set("Cross-Origin-Resource-Policy", "same-origin");

  return next;
}

/** Builds an isolated JavaScript module response. */
function jsResponse(body: string): Response {
  const headers = withIsolationHeaders(
    new Headers({
      "Content-Type": "text/javascript; charset=utf-8",
      "Cache-Control": "no-store",
    }),
  );

  return new Response(body, { status: HTTP_OK, headers });
}

/** Builds an isolated text error response. */
function textResponse(status: number, body: string): Response {
  return new Response(body, {
    status,
    headers: withIsolationHeaders(new Headers({ "Content-Type": "text/plain; charset=utf-8" })),
  });
}

/** Reads an unpatched downloaded executable `<key>.bin` from OPFS inside the service worker. */
async function readOpfsDownloadBinary(key: string): Promise<Uint8Array> {
  if (typeof navigator === "undefined" || !("storage" in navigator)) {
    throw new Error("OPFS storage is unavailable in service worker");
  }
  const root = await navigator.storage.getDirectory();
  const directory = await root.getDirectoryHandle(DOWNLOAD_CACHE_DIRECTORY);
  const handle = await directory.getFileHandle(`${key}.bin`);
  const file = await handle.getFile();

  return new Uint8Array(await file.arrayBuffer());
}

/** Extracts and indexes one Bun binary for lazy per-chunk rewriting. */
async function buildMountedRelease(binary: Uint8Array): Promise<MountedRelease> {
  await initChunkLexer();
  const graph = extractBunGraph(binary);
  const decoder = new TextDecoder();
  const modules = new Map<string, BunModule>();
  const knownModules = new Set<string>();
  const knownEsmModules = new Set<string>();
  for (const mod of graph.modules) {
    modules.set(mod.name, mod);
    knownModules.add(mod.name);
    if (mod.format === "esm") knownEsmModules.add(mod.name);
  }
  const entryName = graph.modules[graph.entryPointId]?.name ?? `${BUNFS_PREFIX}root/cli`;
  const shouldHoistRequire = createCycleSafeHoistDecider({
    readSource: (modulePath) => {
      const mod = modules.get(modulePath);

      return mod?.format === "esm" ? decoder.decode(mod.bytes) : undefined;
    },
    knownModules,
  });

  return {
    entrySubpath: bunfsSubpath(entryName),
    modules,
    knownModules,
    knownEsmModules,
    shouldHoistRequire,
    rewritten: new Map<string, string>(),
  };
}

/** Returns an already-mounted release or mounts it on demand from OPFS `<key>.bin`. */
async function resolveMountedRelease(
  key: string,
  suppliedBinary?: Uint8Array,
): Promise<MountedRelease> {
  if (suppliedBinary !== undefined) {
    const mounting = buildMountedRelease(suppliedBinary);
    mountedReleases.set(key, mounting);

    try {
      return await mounting;
    } catch (error) {
      mountedReleases.delete(key);
      throw error;
    }
  }
  const existing = mountedReleases.get(key);
  if (existing !== undefined) return existing;

  const loading = readOpfsDownloadBinary(key).then(buildMountedRelease);
  mountedReleases.set(key, loading);
  try {
    return await loading;
  } catch (error) {
    mountedReleases.delete(key);
    throw error;
  }
}

/** Resolves a `/$bunfs/...` module path in `release` trying Bun's extensions. */
function findEmbeddedModule(
  release: Readonly<MountedRelease>,
  subpath: string,
): BunModule | undefined {
  const basePath = `${BUNFS_PREFIX}${subpath}`;
  for (const ext of BUNFS_EXTENSIONS) {
    const found = release.modules.get(`${basePath}${ext}`);
    if (found !== undefined) return found;
  }

  return undefined;
}

/** Serves requests under `<scope>__bunfs__/<key>/...`. */
async function handleBunfsRequest(url: URL, bunfsPrefix: string, scope: string): Promise<Response> {
  const tail = url.pathname.slice(bunfsPrefix.length);
  const cut = tail.indexOf("/");
  if (cut <= 0) return textResponse(HTTP_NOT_FOUND, "missing bundle key");
  const key = decodeURIComponent(tail.slice(0, cut));
  const rest = tail.slice(cut + 1);

  if (rest.startsWith(SHIM_SEGMENT) && rest.endsWith(SHIM_SUFFIX)) {
    const rawSpec = rest.slice(SHIM_SEGMENT.length, -SHIM_SUFFIX.length);
    const specifier = decodeURIComponent(rawSpec);
    const requested = (url.searchParams.get("e") ?? "")
      .split(",")
      .map((name) => name.trim())
      .filter((name) => name !== "");

    return jsResponse(renderShimModule(specifier, requested));
  }

  let release: MountedRelease;
  try {
    release = await resolveMountedRelease(key);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    return textResponse(HTTP_NOT_FOUND, message);
  }

  if (rest === ENTRY_FILE) {
    const preludeUrl = `${url.origin}${scope}${SHIM_PRELUDE_FILE}`;
    const entryImport = `./${release.entrySubpath}`;

    return jsResponse(
      `await import(${JSON.stringify(preludeUrl)});\nawait globalThis.__BUN_AFTER_IMPORT(import(${JSON.stringify(entryImport)}));\n`,
    );
  }

  const embedded = findEmbeddedModule(release, rest);
  if (embedded === undefined) {
    return textResponse(HTTP_NOT_FOUND, `embedded module not found: ${rest}`);
  }

  const cached = release.rewritten.get(embedded.name);
  if (cached !== undefined) return jsResponse(cached);

  try {
    let rendered: string;
    if (
      embedded.format !== "esm" ||
      TEXT_ASSET_PATTERN.test(embedded.name) ||
      BINARY_ASSET_PATTERN.test(embedded.name) ||
      embedded.name.endsWith(".json")
    ) {
      rendered = renderAssetModule(embedded.name, embedded.bytes);
    } else {
      const source = new TextDecoder().decode(embedded.bytes);
      const releasePrefix = `${bunfsPrefix}${encodeURIComponent(key)}/`;
      rendered = rewriteChunkModule({
        source,
        modulePath: embedded.name,
        basePrefix: releasePrefix,
        shimPrefix: `${releasePrefix}${SHIM_SEGMENT.slice(0, -1)}`,
        knownModules: release.knownModules,
        knownEsmModules: release.knownEsmModules,
        shouldHoistRequire: (target, topLevel) =>
          release.shouldHoistRequire(embedded.name, target, topLevel),
      }).code;
    }
    release.rewritten.set(embedded.name, rendered);

    return jsResponse(rendered);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    return textResponse(HTTP_SERVER_ERROR, message);
  }
}

globalThis.addEventListener("install", () => {
  skipWaitingNow();
});

globalThis.addEventListener("activate", (event) => {
  if (isExtendableEvent(event)) event.waitUntil(claimClients());
});

globalThis.addEventListener("message", (event) => {
  if (!isMessageEvent(event)) return;
  const payload: unknown = event.data;
  if (typeof payload !== "object" || payload === null) return;
  const messageType: unknown = Reflect.get(payload, "type");
  const port = event.ports[0];
  if (messageType === "clear-bunfs") {
    mountedReleases.clear();
    port?.postMessage({ ok: true });

    return;
  }
  if (messageType !== "register-bunfs") return;

  const key: unknown = Reflect.get(payload, "key");
  const rawBinary: unknown = Reflect.get(payload, "binary");
  if (typeof key !== "string" || key === "") {
    port?.postMessage({ ok: false, error: "register-bunfs requires a release key" });

    return;
  }
  const binary = rawBinary instanceof Uint8Array ? rawBinary : undefined;
  const task = resolveMountedRelease(key, binary).then(
    () => {
      port?.postMessage({ ok: true });
    },
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      port?.postMessage({ ok: false, error: message });
    },
  );
  event.waitUntil(task);
});

globalThis.addEventListener("fetch", (event) => {
  if (!isFetchEvent(event)) return;
  const { request } = event;
  if (request.cache === "only-if-cached" && request.mode !== "same-origin") return;

  const url = new URL(request.url);
  if (url.origin !== globalThis.location.origin) return;

  const scope = scopePathname();
  const bunfsPrefix = `${scope}__bunfs__/`;
  if (url.pathname.startsWith(bunfsPrefix)) {
    event.respondWith(handleBunfsRequest(url, bunfsPrefix, scope));

    return;
  }

  if (request.method !== "GET" && request.method !== "HEAD") return;
  if (
    PASSTHROUGH_PREFIXES.some((prefix) => url.pathname.startsWith(`${scope}${prefix}`)) ||
    url.pathname.startsWith("/@") ||
    url.pathname.startsWith("/node_modules/")
  ) {
    return;
  }

  event.respondWith(
    fetch(request).then((response) => {
      if (response.status === 0) return response;
      if (
        response.headers.get("Cross-Origin-Opener-Policy") === "same-origin" &&
        response.headers.get("Cross-Origin-Embedder-Policy") === "require-corp" &&
        response.headers.get("Cross-Origin-Resource-Policy") === "same-origin"
      ) {
        return response;
      }
      const headers = withIsolationHeaders(new Headers(response.headers));

      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }),
  );
});
