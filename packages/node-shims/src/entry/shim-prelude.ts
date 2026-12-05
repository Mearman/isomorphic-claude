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

/** Runtime `require` matching `BUNDLE_BANNER` for `/$bunfs/` text assets and built-in modules. */
function browserRequire(id: string): unknown {
  if (typeof id === "string" && id.startsWith("/$bunfs/")) {
    const assets: unknown = Reflect.get(globalThis, "__ASSETS");
    if (typeof assets === "object" && assets !== null && id in assets) {
      return Reflect.get(assets, id);
    }
    throw new Error(`embedded file not available: ${id}`);
  }

  return loadShim(id);
}

Reflect.set(globalThis, "__BUN_LOAD_SHIM", loadShim);
Reflect.set(globalThis, "require", browserRequire);
