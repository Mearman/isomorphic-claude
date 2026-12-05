/**
 * Dynamic Unkernel loader and WebAssembly JSPI capability gate keeping GPL-2.0 kernel artifacts strictly on demand.
 */
import { providerError } from "providers-contract/errors.ts";
import type * as UnkernelWebApi from "unkernel/web";

/** Subset of the `unkernel` runtime surface dynamically loaded by `provider-unkernel`. */
export interface UnkernelRuntimeModule {
  readonly checkSupport: typeof UnkernelWebApi.checkSupport;
  readonly createKernel: typeof UnkernelWebApi.createKernel;
  readonly fetchRoutes: typeof UnkernelWebApi.fetchRoutes;
}

/** Result returned by {@link supportsUnkernel}. */
export interface UnkernelSupportStatus {
  readonly supported: boolean;
  readonly wasm: boolean;
  readonly bigint: boolean;
  readonly jspi: boolean;
  readonly problems: readonly string[];
}

function isNodeRuntime(): boolean {
  return (
    typeof process === "object" &&
    typeof process.versions === "object" &&
    typeof process.versions.node === "string"
  );
}

/**
 * Synchronous feature check for WebAssembly JSPI (`WebAssembly.Suspending` and `WebAssembly.promising`, Chrome/Edge 137+, Firefox 153+, Safari 27+) without importing GPL kernel assets.
 */
export function hasWebAssemblyJspi(): boolean {
  if (typeof WebAssembly !== "object" || typeof BigInt !== "function") return false;

  return (
    "Suspending" in WebAssembly &&
    typeof Reflect.get(WebAssembly, "Suspending") === "function" &&
    "promising" in WebAssembly &&
    typeof Reflect.get(WebAssembly, "promising") === "function"
  );
}

/** Dynamically imports `unkernel` (`unkernel/node` on Node.js or `unkernel/web` in browsers/workers). */
export async function loadUnkernelRuntime(target?: "web" | "node"): Promise<UnkernelRuntimeModule> {
  const mode = target ?? (isNodeRuntime() ? "node" : "web");
  try {
    if (mode === "node") {
      const mod = await import("unkernel/node");

      return {
        checkSupport: mod.checkSupport,
        createKernel: mod.createKernel,
        fetchRoutes: mod.fetchRoutes,
      };
    }
    const mod = await import("unkernel/web");

    return {
      checkSupport: mod.checkSupport,
      createKernel: mod.createKernel,
      fetchRoutes: mod.fetchRoutes,
    };
  } catch (error) {
    throw providerError(
      "ENOSYS",
      `optional 'unkernel' runtime failed to load: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Performs a full JSPI and WebAssembly support check (dynamic import + live suspend/resume test when JSPI primitives exist).
 */
export async function supportsUnkernel(
  options: Readonly<{
    target?: "web" | "node";
    loader?: () => Promise<UnkernelRuntimeModule>;
  }> = {},
): Promise<UnkernelSupportStatus> {
  if (!hasWebAssemblyJspi()) {
    return {
      supported: false,
      wasm: typeof WebAssembly === "object",
      bigint: typeof BigInt === "function",
      jspi: false,
      problems: [
        "WebAssembly JSPI (WebAssembly.Suspending / WebAssembly.promising) is unavailable",
      ],
    };
  }

  try {
    const runtime = await (options.loader?.() ?? loadUnkernelRuntime(options.target));
    const report = await runtime.checkSupport();

    return {
      supported: report.ok,
      wasm: report.wasm,
      bigint: report.bigint,
      jspi: report.jspi,
      problems: report.problems,
    };
  } catch (error) {
    return {
      supported: false,
      wasm: typeof WebAssembly === "object",
      bigint: typeof BigInt === "function",
      jspi: true,
      problems: [error instanceof Error ? error.message : String(error)],
    };
  }
}
