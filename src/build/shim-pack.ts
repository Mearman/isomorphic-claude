/**
 * Makes the pack of files the in-browser build needs (`src/build/pack-types.ts`): everything the shims, the Bun shim and the entry import, read from the repository the way the build-time bundle reads it.
 */
import { build } from "esbuild";
import type { Plugin, PluginBuild } from "esbuild";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { PACK_ROOT } from "./pack-types.ts";
import type { ShimPack } from "./pack-types.ts";
import { NPM_ALIASES } from "./bundle.ts";

/** The directories whose source files are entry points of the scan: each is imported by the entry or by a shim at run time. */
const SCANNED_DIRECTORIES = ["src/shims", "src/bun", "src/entry"];

/** Marks a resolution the recording plugin asked for itself, which must not be recorded again. */
const RECORDING = "recording";

/**
 * The source files under a directory that the browser build can import: TypeScript that is neither a test, a declaration nor a hidden file.
 * Hidden files are left out because a macOS tar writes an AppleDouble `._name.ts` beside each file, and that is not TypeScript.
 */
export function sourcesIn(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const full = path.join(directory, name);
    if (statSync(full).isDirectory()) return sourcesIn(full);

    return !name.startsWith(".") && name.endsWith(".ts") && !/\.(?:unit\.test|d)\.ts$/.test(name)
      ? [full]
      : [];
  });
}

/** Where a path in the repository appears in the pack. */
function virtualPath(root: string, file: string): string {
  return `${PACK_ROOT}/${path.relative(root, file).split(path.sep).join("/")}`;
}

/** The name of the generated entry that imports the packages the built-in modules map to, so they are read from the package directory. */
const PACKAGE_ROOTS = "package-roots";

/**
 * Reads every file the shims, the Bun shim and the entry import, and records what each import resolved to.
 * @param root - The repository root: where `src` and `node_modules` are.
 * @returns The pack. Resolution follows the build's own: browser conditions and fields, and symbolic links followed to the package's real location.
 */
export async function createShimPack(root: string): Promise<ShimPack> {
  const files: Record<string, string> = {};
  const resolutions: Record<string, Record<string, string>> = {};
  const keep = (file: string): string => {
    const virtual = virtualPath(root, file);
    files[virtual] ??= readFileSync(file, "utf8");

    return virtual;
  };
  const record = (table: string, specifier: string, resolved: string): void => {
    (resolutions[table] ??= {})[specifier] = keep(resolved);
  };
  const recorder: Plugin = {
    name: "record-resolutions",
    setup(builder: PluginBuild) {
      builder.onResolve({ filter: new RegExp(`^${PACKAGE_ROOTS}$`) }, (args) => ({
        path: args.path,
        namespace: PACKAGE_ROOTS,
      }));
      builder.onLoad({ filter: /.*/, namespace: PACKAGE_ROOTS }, () => ({
        loader: "js",
        resolveDir: root,
        contents: Object.values(NPM_ALIASES)
          .map((specifier) => `import ${JSON.stringify(specifier)};`)
          .join("\n"),
      }));
      builder.onResolve({ filter: /.*/ }, async (args) => {
        if (args.pluginData === RECORDING || args.kind === "entry-point") return undefined;
        const result = await builder.resolve(args.path, {
          importer: args.importer,
          namespace: args.namespace,
          resolveDir: args.resolveDir,
          kind: args.kind,
          pluginData: RECORDING,
        });
        if (result.errors.length > 0 || result.external) return result;
        record(
          args.namespace === PACKAGE_ROOTS ? PACK_ROOT : virtualPath(root, args.importer),
          args.path,
          result.path,
        );

        return result;
      });
    },
  };
  const entryPoints = SCANNED_DIRECTORIES.flatMap((directory) =>
    sourcesIn(path.join(root, directory)),
  );
  for (const entry of entryPoints) keep(entry);
  await build({
    absWorkingDir: root,
    entryPoints: [...entryPoints, PACKAGE_ROOTS],
    outdir: "unused",
    write: false,
    bundle: true,
    format: "esm",
    platform: "browser",
    conditions: ["browser", "import"],
    mainFields: ["browser", "module", "main"],
    // The program's modules and Node's `node:` modules are the build's own to claim.
    external: ["/$bunfs/*", "node:*"],
    logLevel: "silent",
    plugins: [recorder],
  });

  return { files, resolutions };
}
