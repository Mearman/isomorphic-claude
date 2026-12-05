/**
 * Extracts the module graph from a downloaded Bun executable and bundles it with an injected esbuild, so the page can pass esbuild-wasm's `build` and the tests Node's.
 */
import { extractBunGraph } from "../build/bun-extract.ts";
import type { BunGraph } from "../build/bun-extract.ts";
import { bundleBrowser } from "../build/bundle.ts";
import type { BundleOptions, EsbuildBuild } from "../build/bundle.ts";
import { StageError, messageOf } from "./errors.ts";

/** The stages `buildInBrowser` reports progress for. */
export type BuildStage = "extract" | "bundle";

/** Options of `buildInBrowser`. */
export interface BrowserBuildOptions {
  /** The executable's bytes, as `downloadExecutable` returns them. */
  readonly binary: Uint8Array;
  /** esbuild's `build`: esbuild-wasm's on the page, the native one in tests. */
  readonly esbuild: EsbuildBuild;
  /** Where the shims, the entry file and the polyfill packages are, as `bundleBrowser` takes them; the page supplies locations its `esbuild` can read. */
  readonly layout: Pick<BundleOptions, "shimDir" | "entryPoint" | "packageDir">;
  /** The version the release is known to be, used when the entry module does not declare one. */
  readonly expectedVersion?: string;
  /** Called as each stage starts. */
  readonly onStage?: (stage: BuildStage) => void;
  /** Called with sub-step details during extraction and bundling. */
  readonly onDetail?: (detail: string) => void;
}

/** What `buildInBrowser` produces. */
export interface BrowserBuild {
  /** The bundle: one ES module. */
  readonly bundle: string;
  /** Bun's embedded text assets, keyed by their `/$bunfs/` id. */
  readonly assets: Record<string, string>;
  /** Optional base64-encoded binary embedded assets, keyed by `/$bunfs/` id. */
  readonly binaryAssets?: Readonly<Record<string, string>>;
  /** The Claude Code version the entry module declares, else `expectedVersion`. */
  readonly version: string;
  /** The specifiers stubbed as missing, for the page to show. */
  readonly missing: readonly string[];
}

const DECLARED_VERSION = /\bVERSION:"(\d+\.\d+\.\d+)"/;
const BYTES_PER_MEGABYTE = 1_000_000;
const MEGABYTE_DIGITS = 1;

/** The version the entry module declares as `VERSION:"x.y.z"`. */
export function declaredVersion(graph: Readonly<BunGraph>): string | undefined {
  const entry = graph.modules[graph.entryPointId];

  return entry === undefined
    ? undefined
    : DECLARED_VERSION.exec(new TextDecoder().decode(entry.bytes))?.[1];
}

/**
 * Extracts the executable's module graph and bundles it for the browser.
 * @param options - The executable, esbuild's `build`, where the shims are and a progress callback.
 * @returns The bundle, its text assets, its version and the specifiers stubbed as missing.
 * @throws `StageError` with stage `extract` when the executable's layout is not recognised or names no version, and with stage `bundle` when bundling fails; neither message quotes the program's source.
 */
export async function buildInBrowser(options: BrowserBuildOptions): Promise<BrowserBuild> {
  options.onStage?.("extract");
  const sizeMb = (options.binary.byteLength / BYTES_PER_MEGABYTE).toFixed(MEGABYTE_DIGITS);
  options.onDetail?.(`parsing binary (${sizeMb} MB)`);
  // Yield one macrotask so the page can paint the extract stage before synchronous parsing blocks the thread.
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
  let graph: BunGraph;
  try {
    graph = extractBunGraph(options.binary);
  } catch (error) {
    throw new StageError("extract", messageOf(error), { cause: error });
  }
  options.onDetail?.(`extracted ${String(graph.modules.length)} modules`);
  const version = declaredVersion(graph) ?? options.expectedVersion;
  if (version === undefined) {
    throw new StageError("extract", "the executable declares no version and none was expected");
  }
  options.onStage?.("bundle");
  try {
    const result = await bundleBrowser({
      modules: graph.modules,
      ...options.layout,
      build: options.esbuild,
      ...(options.onDetail === undefined ? {} : { onProgress: options.onDetail }),
    });

    return {
      bundle: result.code,
      assets: { ...result.assets },
      ...(result.binaryAssets === undefined ? {} : { binaryAssets: { ...result.binaryAssets } }),
      version,
      missing: result.missing,
    };
  } catch (error) {
    throw new StageError("bundle", messageOf(error), { cause: error });
  }
}
