/**
 * The files the in-browser build reads from a file system the browser does not have: the shim sources, the entry file and the npm packages the shims import, carried as data and served to esbuild-wasm by a plugin. `src/build/shim-pack.ts` makes the pack when the page is built.
 */
import type { Plugin } from "esbuild";
import { z } from "zod";
import type { BrowserBuildOptions } from "./browser-build.ts";
import type { EsbuildBuild } from "../build/bundle.ts";

/** The directory every file of the pack appears to be under. */
export const PACK_ROOT = "/pack";

/** Where the shim sources are, in the pack. */
export const PACK_SHIM_DIR = `${PACK_ROOT}/src/shims`;

/** The entry file, in the pack. */
export const PACK_ENTRY = `${PACK_ROOT}/src/entry/browser-entry.ts`;

/** The files of the pack and how the imports in them resolve. */
export const shimPackSchema = z.object({
  /** Each file's text, by its path under `PACK_ROOT`. */
  files: z.record(z.string(), z.string()),
  /** For each importing file (or, for the package directory itself, `PACK_ROOT`), the file each import specifier resolved to when the pack was made. */
  resolutions: z.record(z.string(), z.record(z.string(), z.string())),
});

/** A pack of the shims and their packages. */
export type ShimPack = z.infer<typeof shimPackSchema>;

/** The namespace of modules served from the pack. */
const NAMESPACE = "pack";

const LOADERS: Readonly<Record<string, "ts" | "js" | "json">> = {
  ".ts": "ts",
  ".js": "js",
  ".mjs": "js",
  ".cjs": "js",
  ".json": "json",
};

/** The loader for a file name, by its extension. */
function loaderOf(file: string): "ts" | "js" | "json" {
  const dot = file.lastIndexOf(".");

  return LOADERS[dot < 0 ? "" : file.slice(dot)] ?? "js";
}

/** The directory part of a pack path. */
function directoryOf(file: string): string {
  return file.slice(0, Math.max(file.lastIndexOf("/"), 1));
}

/** Resolves and loads the pack's files, for esbuild to run after the plugins that claim Node's built-in modules and the program's own. */
function packPlugin(pack: Readonly<ShimPack>): Plugin {
  return {
    name: "shim-pack",
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        if (Object.hasOwn(pack.files, args.path)) {
          return { path: args.path, namespace: NAMESPACE };
        }
        const table = args.namespace === NAMESPACE ? args.importer : args.resolveDir;
        const target = Object.hasOwn(pack.resolutions, table)
          ? pack.resolutions[table]?.[args.path]
          : undefined;

        return target === undefined ? undefined : { path: target, namespace: NAMESPACE };
      });
      build.onLoad({ filter: /.*/, namespace: NAMESPACE }, (args) => {
        const contents = pack.files[args.path];

        return contents === undefined
          ? { errors: [{ text: `${args.path} is not in the shim pack` }] }
          : { contents, loader: loaderOf(args.path), resolveDir: directoryOf(args.path) };
      });
    },
  };
}

/**
 * The layout of the pack, for `buildInBrowser`.
 * @returns The shim directory, the entry file and the package directory, all inside the pack.
 */
export function packLayout(): BrowserBuildOptions["layout"] {
  return { shimDir: PACK_SHIM_DIR, entryPoint: PACK_ENTRY, packageDir: PACK_ROOT };
}

/**
 * Makes esbuild read the shims and their packages from a pack instead of a file system.
 * @param build - esbuild's `build`, such as esbuild-wasm's.
 * @param pack - The pack.
 * @returns A `build` whose plugin list ends with the pack's plugin, so Node's built-in modules and the program's own imports are still claimed first.
 */
export function withShimPack(build: EsbuildBuild, pack: Readonly<ShimPack>): EsbuildBuild {
  return async (options) =>
    build({ ...options, plugins: [...(options.plugins ?? []), packPlugin(pack)] });
}
