/**
 * Browser prelude for multi-chunk native ESM execution: installs globals and built-in shims before any dynamically served program chunk evaluates.
 */
import "../shims/process-early.ts";
import "../shims/process-global.ts";
import "../shims/registry.ts";
import "../bun/bun-shim.ts";

declare global {
  /** Resolves a built-in Node/Bun shim or stub by specifier for generated ESM wrapper modules. */
  var __BUN_LOAD_SHIM: ((specifier: string) => unknown) | undefined;
  /** Queues a cycle-breaking `/$bunfs/` ESM module URL to be preloaded once the enclosing dynamic `import()` settles. */
  var __BUN_DEFER_REQUIRE: ((id: string, url: string) => void) | undefined;
  /** Flushes any cycle-breaking deferred module imports queued while `pending` evaluated. */
  var __BUN_AFTER_IMPORT: (<T>(pending: Readonly<Promise<T>>) => Promise<T>) | undefined;
  /** Synchronously reads a preloaded cycle-breaking `/$bunfs/` ESM module namespace. */
  var __BUN_REQUIRE: ((id: string) => unknown) | undefined;
}

const requiredModules = new Map<string, unknown>();
const requiredErrors = new Map<string, unknown>();
const deferredQueue = new Map<string, string>();
const pendingDeferred = new Map<string, Promise<void>>();

/** Starts importing one deferred `/$bunfs/` module URL and records its namespace or load error once settled. */
function startDeferredImport(id: string, url: string): void {
  const task = import(/* @vite-ignore */ url).then(
    (mod: unknown) => {
      requiredModules.set(id, mod);
    },
    (error: unknown) => {
      requiredErrors.set(id, error);
    },
  );
  const tracked = task.finally(() => {
    pendingDeferred.delete(id);
  });
  pendingDeferred.set(id, tracked);
}

/** Queues a deferred `/$bunfs/` ESM chunk for preloading after the enclosing dynamic `import()` resolves. */
function deferRequire(id: string, url: string): void {
  if (requiredModules.has(id) || requiredErrors.has(id) || pendingDeferred.has(id)) return;
  deferredQueue.set(id, url);
}

/** Drains and awaits all queued or in-flight deferred module preloads, including transitive waves. */
async function flushDeferredRequires(): Promise<void> {
  if (deferredQueue.size === 0 && pendingDeferred.size === 0) return;
  const batch = [...deferredQueue.entries()];
  deferredQueue.clear();
  for (const [id, url] of batch) {
    if (!requiredModules.has(id) && !requiredErrors.has(id) && !pendingDeferred.has(id)) {
      startDeferredImport(id, url);
    }
  }
  if (pendingDeferred.size > 0) {
    await Promise.all([...pendingDeferred.values()]);
  }

  await flushDeferredRequires();
}

/** Awaits a dynamic `import()` and ensures any cycle-breaking deferred dependencies it registered are loaded first. */
async function afterImport<T>(pending: Readonly<Promise<T>>): Promise<T> {
  const loaded = await pending;
  await flushDeferredRequires();

  return loaded;
}

/** Reads a preloaded deferred `/$bunfs/` ESM module synchronously, rethrowing any load failure. */
function requireDeferred(id: string): unknown {
  if (requiredModules.has(id)) return requiredModules.get(id);
  if (requiredErrors.has(id)) throw requiredErrors.get(id);
  throw new Error(`deferred embedded module not yet loaded: ${id}`);
}

/** Looks up a shimmed built-in module or network/missing stub for a bare specifier. */
function loadShim(specifier: string): unknown {
  if (specifier.startsWith("bun:") && specifier !== "bun:jsc") {
    throw new Error(`bun module not available: ${specifier}`);
  }
  const normalized = specifier.replace(/^node:/u, "");
  const modules = globalThis.__NODE_MODULES;
  if (modules !== undefined && normalized in modules) {
    return Reflect.get(modules, normalized);
  }
  const stub = globalThis.__NODE_STUB?.(normalized);
  if (stub !== undefined) {
    return stub;
  }
  throw new Error(`module ${specifier} is not available in the browser shim`);
}

/** Runtime `require` matching `BUNDLE_BANNER` for `/$bunfs/` preloaded modules, text assets and built-in modules. */
function browserRequire(id: string): unknown {
  if (typeof id === "string" && id.startsWith("/$bunfs/")) {
    if (requiredModules.has(id)) return requiredModules.get(id);
    if (requiredErrors.has(id)) throw requiredErrors.get(id);
    const assets: unknown = Reflect.get(globalThis, "__ASSETS");
    if (typeof assets === "object" && assets !== null && id in assets) {
      return Reflect.get(assets, id);
    }
    throw new Error(`embedded file not available: ${id}`);
  }

  return loadShim(id);
}

Reflect.set(globalThis, "__BUN_LOAD_SHIM", loadShim);
Reflect.set(globalThis, "__BUN_DEFER_REQUIRE", deferRequire);
Reflect.set(globalThis, "__BUN_AFTER_IMPORT", afterImport);
Reflect.set(globalThis, "__BUN_REQUIRE", requireDeferred);
Reflect.set(globalThis, "require", browserRequire);
