/**
 * Bundles the module graph embedded in a Bun executable into one browser ES module with esbuild. The graph is served from memory (an esbuild plugin with `onResolve` and `onLoad` over a `Map`), Node's built-in modules resolve to the shims in a directory, the entry imports the shims that define globals before the program, and Bun's embedded text assets are collected for the runtime `require` of `/$bunfs/` ids.
 *
 * The only changes made to the program's source are the three mechanical rewrites of `rewriteBunSource`.
 */
import type {
  BuildOptions,
  BuildResult,
  OnResolveArgs,
  OnResolveResult,
  Plugin,
  PluginBuild,
} from "esbuild";
import {
  BINARY_ASSET_PATTERN,
  TEXT_ASSET_PATTERN,
  collectEmbeddedAssets,
} from "./embedded-assets.ts";

import type { BunModule } from "./bun-extract.ts";

/** The `build` function of esbuild or esbuild-wasm, so the same plugin runs under either. */
export type EsbuildBuild = (options: BuildOptions) => Promise<BuildResult>;

/** Options of `bundleBrowser`. */
export interface BundleOptions {
  /** The embedded modules, as `extractBunModules` returns them; names are `/$bunfs/...` paths. */
  readonly modules: readonly BunModule[];
  /** The directory holding the shim sources (`fs.ts`, `os.ts` and so on) that stand in for Node's built-in modules. */
  readonly shimDir: string;
  /** The entry file, which imports the shims that define globals and then `/$bunfs/root/cli`. */
  readonly entryPoint: string;
  /** The directory whose `node_modules` supplies npm packages (the polyfills the shims alias to, and any package the program imports that Bun did not embed). */
  readonly packageDir: string;
  /** esbuild's `build`; the tests and the CLI pass the native one, a page passes esbuild-wasm's. */
  readonly build: EsbuildBuild;
  /** Called with human-readable sub-step progress while bundling. */
  readonly onProgress?: (detail: string) => void;
}

/** What `bundleBrowser` produces. */
export interface BundleResult {
  /** The bundle: one ES module. */
  readonly code: string;
  /** Bun's embedded text assets keyed by their `/$bunfs/` id, for the page to publish as `globalThis.__ASSETS`. */
  readonly assets: Readonly<Record<string, string>>;
  /** Optional base64-encoded embedded binary assets (such as `.zst`), published as `globalThis.__BINARY_ASSETS`. */
  readonly binaryAssets?: Readonly<Record<string, string>>;
  /** The specifiers that resolved to nothing and were replaced by a stub that throws when used. */
  readonly missing: readonly string[];
  /** The text of each esbuild warning. */
  readonly warnings: readonly string[];
}

/** A built-in module's shim: the shim file inside `shimDir` and, optionally, the export that stands for the module. */
export const SHIM_ALIASES: Readonly<Record<string, string>> = {
  fs: "fs.ts",
  "fs/promises": "fs-promises.ts",
  os: "os.ts",
  tty: "tty.ts",
  crypto: "crypto.ts",
  child_process: "child_process.ts",
  url: "url.ts",
  process: "process.ts",
  path: "path.ts",
  "path/posix": "path.ts",
  "path/win32": "path.ts#win32",
  "stream/promises": "promises.ts#streamPromises",
  "timers/promises": "promises.ts#timersPromises",
  "stream/web": "promises.ts#streamWeb",
  "stream/consumers": "promises.ts#streamConsumers",
  "util/types": "promises.ts#utilTypes",
  util: "util.ts",
  buffer: "buffer.ts",
  stream: "stream.ts",
  events: "events.ts",
  readline: "readline.ts#readline",
  "readline/promises": "readline.ts#readlinePromises",
  http: "netstubs.ts#http",
  https: "netstubs.ts#https",
  net: "netstubs.ts#net",
  tls: "netstubs.ts#tls",
  zlib: "netstubs.ts#zlib",
  dns: "netstubs.ts#dns",
  http2: "netstubs.ts#http2",
  v8: "netstubs.ts#v8",
  vm: "vm.ts#vm",
  "bun:jsc": "bun-jsc.ts#bunJsc",
};

/** Built-in modules provided by npm packages: the specifier to resolve from `packageDir` (a trailing slash keeps esbuild from treating it as the built-in). */
export const NPM_ALIASES: Readonly<Record<string, string>> = {
  assert: "assert/",
  string_decoder: "string_decoder/",
};

/** Built-in modules the small `misc.ts` shim exports one object for each. */
const MISC_ALIASES: ReadonlySet<string> = new Set([
  "timers",
  "perf_hooks",
  "worker_threads",
  "async_hooks",
  "module",
]);

/** The name `misc.ts` exports for a built-in whose own name is not a valid identifier. */
const MISC_EXPORT: Readonly<Record<string, string>> = { module: "module_" };

/** Node's built-in module names, to tell a missing built-in from a missing package. */
const NODE_BUILTINS: ReadonlySet<string> = new Set([
  "assert",
  "assert/strict",
  "async_hooks",
  "buffer",
  "child_process",
  "cluster",
  "console",
  "constants",
  "crypto",
  "dgram",
  "diagnostics_channel",
  "dns",
  "dns/promises",
  "domain",
  "events",
  "fs",
  "fs/promises",
  "http",
  "http2",
  "https",
  "inspector",
  "module",
  "net",
  "os",
  "path",
  "path/posix",
  "path/win32",
  "perf_hooks",
  "process",
  "punycode",
  "querystring",
  "readline",
  "readline/promises",
  "repl",
  "stream",
  "stream/consumers",
  "stream/promises",
  "stream/web",
  "string_decoder",
  "sys",
  "timers",
  "timers/promises",
  "tls",
  "trace_events",
  "tty",
  "url",
  "util",
  "util/types",
  "v8",
  "vm",
  "wasi",
  "worker_threads",
  "zlib",
]);

/** The namespace of modules served from the in-memory graph. */
const BUNFS = "bunfs";
/** The prefix of every embedded module's name. */
const BUNFS_PREFIX = "/$bunfs/";
const SHIM_NAMESPACE = "shim";
const MISC_NAMESPACE = "misc";
const MISSING_NAMESPACE = "missing";
const BUN_STUB_NAMESPACE = "bunstub";
/** `pluginData` marking a resolution the plugin itself requested, which must reach esbuild's own resolver. */
const NATIVE = "native";
const EXTENSIONS = ["", ".js", ".mjs", ".json", "/index.js"] as const;
const PROGRESS_EVERY_MODULES = 25;
const PROGRESS_EVERY_RESOLVES = 250;
const PROGRESS_INTERVAL_MS = 150;
const LINK_IDLE_MS = 2000;
const BYTES_PER_MEGABYTE = 1_000_000;
const MEGABYTE_DIGITS = 1;

/** The code that precedes the bundle: `require` for the program's non-literal and `/$bunfs/` requires, backed by globals the page provides. */
export const BUNDLE_BANNER =
  'var require=(id)=>{if(typeof id==="string"&&id.startsWith("/$bunfs/")){const a=globalThis.__ASSETS&&globalThis.__ASSETS[id];if(a!==undefined)return a;throw new Error("embedded file not available: "+id)}const m=globalThis.__NODE_MODULES&&globalThis.__NODE_MODULES[String(id).replace(/^node:/,"")];if(m)return m;const stub=globalThis.__NODE_STUB&&globalThis.__NODE_STUB(String(id).replace(/^node:/,""));if(stub)return stub;throw new Error("require("+id+") is not available in the browser shim")};';

/** The directory part of a POSIX path. */
function dirname(path: string): string {
  const cut = path.lastIndexOf("/");

  return cut <= 0 ? "/" : path.slice(0, cut);
}

/** Joins `base` and a relative `specifier` and resolves `.` and `..` segments, as POSIX paths do. */
function resolveRelative(base: string, specifier: string): string {
  const parts: string[] = [];
  for (const segment of `${base}/${specifier}`.split("/")) {
    if (segment === "..") {
      parts.pop();
    } else if (segment !== "." && segment !== "") {
      parts.push(segment);
    }
  }

  return `/${parts.join("/")}`;
}

/**
 * Applies the three mechanical rewrites the browser needs to a program module's text, and nothing else: `import.meta.require` becomes `require`, and `import.meta.dir` and `import.meta.dirname` become the string of the module's directory in Bun's virtual file system.
 * @param text - The module's source.
 * @param directory - The module's directory, such as `/$bunfs/root`.
 * @returns The rewritten source.
 */
export function rewriteBunSource(text: string, directory: string): string {
  return text
    .replace(/import\.meta\.require(?![\w$])/g, () => "require")
    .replace(/import\.meta\.(?:dirname|dir)(?![\w$])/g, () => JSON.stringify(directory));
}

/** The source of a module that throws a clear error when anything on it is used. */
function missingModuleSource(specifier: string): string {
  const quoted = JSON.stringify(specifier);

  return `module.exports = new Proxy({}, { get(_, k) { if (k === "__esModule") return false; if (k === "then") return undefined; return function () { throw new Error(${quoted} + " is not available in the browser shim (" + ${quoted} + "." + String(k) + ")"); }; } });`;
}

/** The members of a shimmed module that are modules of their own, by member, with the name the audit records them under. */
const NESTED_MODULES: Readonly<Record<string, string>> = { fs: "promises=fs/promises" };

/** The source of a CommonJS wrapper over a shim file, so that names the program imports but never calls need not exist. When the host has set `globalThis.__SHIM_RECORDER` (and the registry has put `recordModule` on `globalThis.__SHIM_RECORD_MODULE`, see `recorder.ts`), the module it exports records the calls made on it; otherwise it is the plain object. */
function shimSource(shimDir: string, name: string, alias: string): string {
  const [file = "", exportName] = alias.split("#");
  const required = `require(${JSON.stringify(`${shimDir}/${file}`)})`;
  if (exportName !== undefined) {
    return `module.exports = ${required}[${JSON.stringify(exportName)}];`;
  }
  const nested = JSON.stringify(
    Object.entries(NESTED_MODULES)
      .filter(([key]) => key === name)
      .map(([, entry]) => entry.split("=")),
  );

  return `const ns = ${required}; const d = ns.default && typeof ns.default === "object" ? ns.default : {}; const merged = Object.assign({}, ns, d); const record = globalThis.__SHIM_RECORDER; const wrap = globalThis.__SHIM_RECORD_MODULE; module.exports = record && wrap ? wrap(${JSON.stringify(name)}, merged, record, new Map(${nested})) : merged;`;
}

/** Reports throttled module resolution and loading progress and switches to linking when resolution and loads go quiet or finish. */
interface BundleProgress {
  readonly importResolved: () => void;
  readonly embeddedLoaded: (byteLength: number) => void;
  readonly shimLoaded: () => void;
  readonly finish: () => void;
  readonly cleanup: () => void;
}

/** Creates a progress tracker for one `bundleBrowser` invocation. */
function createBundleProgress(
  embeddedTotal: number,
  onProgress?: (detail: string) => void,
): BundleProgress {
  if (onProgress === undefined) {
    return {
      importResolved: () => undefined,
      embeddedLoaded: () => undefined,
      shimLoaded: () => undefined,
      finish: () => undefined,
      cleanup: () => undefined,
    };
  }
  let resolved = 0;
  let embedded = 0;
  let shims = 0;
  let loadedBytes = 0;
  let lastReportAt = 0;
  let lastDetail = "";
  let linkTimer: ReturnType<typeof setTimeout> | undefined;

  const emit = (detail: string): void => {
    if (detail === lastDetail) return;
    lastDetail = detail;
    onProgress(detail);
  };
  const cleanup = (): void => {
    if (linkTimer !== undefined) {
      clearTimeout(linkTimer);
      linkTimer = undefined;
    }
  };
  const resetLinkTimer = (): void => {
    cleanup();
    linkTimer = setTimeout(() => {
      linkTimer = undefined;
      emit("linking bundle");
    }, LINK_IDLE_MS);
  };
  const currentDetail = (): string => {
    if (embedded === 0 && shims === 0) {
      return `resolving imports (${String(resolved)} resolved)`;
    }
    const sizeMb = (loadedBytes / BYTES_PER_MEGABYTE).toFixed(MEGABYTE_DIGITS);
    const resolvedPart = resolved > 0 ? `, ${String(resolved)} imports resolved` : "";

    return `transforming modules (${String(embedded)}/${String(embeddedTotal)} embedded, ${sizeMb} MB, ${String(shims)} shims${resolvedPart})`;
  };
  const report = (force: boolean): void => {
    const totalLoaded = embedded + shims;
    const now = Date.now();
    if (
      force ||
      (totalLoaded === 0 && (resolved === 1 || resolved % PROGRESS_EVERY_RESOLVES === 0)) ||
      (totalLoaded > 0 && (totalLoaded === 1 || totalLoaded % PROGRESS_EVERY_MODULES === 0)) ||
      now - lastReportAt >= PROGRESS_INTERVAL_MS
    ) {
      lastReportAt = now;
      emit(currentDetail());
    }
    resetLinkTimer();
  };

  return {
    importResolved: () => {
      resolved += 1;
      report(resolved === 1 && embedded === 0 && shims === 0);
    },
    embeddedLoaded: (byteLength: number) => {
      embedded += 1;
      loadedBytes += byteLength;
      report(embedded === 1 || embedded >= embeddedTotal);
    },
    shimLoaded: () => {
      shims += 1;
      report(false);
    },
    finish: () => {
      cleanup();
      if (embedded > 0 || shims > 0 || resolved > 0) emit("linking bundle");
    },
    cleanup,
  };
}

/** The plugin that serves the module graph and maps Node's built-in modules to the shims. */
function createPlugin(
  modules: ReadonlyMap<string, BunModule>,
  options: Pick<BundleOptions, "shimDir" | "packageDir">,
  missing: Set<string>,
  progress: BundleProgress,
): Plugin {
  const decoder = new TextDecoder();
  const shimPrefix = `${options.shimDir}/`;

  /** Looks a program-internal path up in the graph, trying the extensions Bun's resolver would. */
  const lookup = (path: string): OnResolveResult => {
    for (const extension of EXTENSIONS) {
      if (modules.has(path + extension)) {
        return { path: path + extension, namespace: BUNFS };
      }
    }

    return { errors: [{ text: `${path} is not a module embedded in the executable` }] };
  };

  /** Resolves a bare specifier from the program, a polyfill or an npm package. */
  const resolveBare = async (
    build: PluginBuild,
    args: OnResolveArgs,
  ): Promise<OnResolveResult | undefined> => {
    if (args.pluginData === NATIVE || args.importer.startsWith(shimPrefix)) {
      return undefined;
    }
    const name = args.path.replace(/^node:/, "");
    if (name in SHIM_ALIASES) {
      return { path: name, namespace: SHIM_NAMESPACE };
    }
    if (args.path.startsWith("bun:")) {
      missing.add(args.path);

      return { path: args.path, namespace: BUN_STUB_NAMESPACE };
    }
    const polyfill = NPM_ALIASES[name];
    const request = polyfill ?? args.path;
    if (polyfill === undefined && MISC_ALIASES.has(name)) {
      return { path: name, namespace: MISC_NAMESPACE };
    }
    if (args.namespace !== BUNFS && !NODE_BUILTINS.has(name)) {
      // A package's own dependency resolves from that package's location, as esbuild does by default.
      return undefined;
    }
    const resolved = await build.resolve(request, {
      resolveDir: options.packageDir,
      kind: args.kind,
      pluginData: NATIVE,
    });
    if (resolved.errors.length === 0) {
      return { path: resolved.path, namespace: resolved.namespace };
    }
    missing.add(NODE_BUILTINS.has(name) ? `node:${name}` : args.path);

    return { path: NODE_BUILTINS.has(name) ? name : args.path, namespace: MISSING_NAMESPACE };
  };

  return {
    name: "browser-bun",
    setup(build) {
      build.onResolve({ filter: /^\/\$bunfs\// }, (args) => {
        progress.importResolved();

        return lookup(args.path);
      });
      build.onResolve({ filter: /^\.\.?(?:\/|$)/ }, (args) => {
        if (args.namespace !== BUNFS) return undefined;
        progress.importResolved();

        return lookup(resolveRelative(dirname(args.importer), args.path));
      });
      build.onResolve({ filter: /^[^./]/ }, async (args) => {
        if (args.pluginData !== NATIVE && !args.importer.startsWith(shimPrefix)) {
          progress.importResolved();
        }

        return resolveBare(build, args);
      });
      build.onLoad({ filter: /.*/, namespace: SHIM_NAMESPACE }, (args) => {
        const alias = SHIM_ALIASES[args.path];
        if (alias === undefined) {
          return { errors: [{ text: `no shim for ${args.path}` }] };
        }
        progress.shimLoaded();

        return {
          loader: "js",
          resolveDir: options.shimDir,
          contents: shimSource(options.shimDir, args.path, alias),
        };
      });
      build.onLoad({ filter: /.*/, namespace: MISC_NAMESPACE }, (args) => {
        progress.shimLoaded();

        return {
          loader: "js",
          resolveDir: options.shimDir,
          contents: `import * as m from ${JSON.stringify(`${options.shimDir}/misc.ts`)}; module.exports = m[${JSON.stringify(MISC_EXPORT[args.path] ?? args.path)}];`,
        };
      });
      build.onLoad({ filter: /.*/, namespace: MISSING_NAMESPACE }, (args) => ({
        loader: "js",
        contents: missingModuleSource(args.path),
      }));
      build.onLoad({ filter: /.*/, namespace: BUN_STUB_NAMESPACE }, (args) => ({
        loader: "js",
        contents: `throw new Error(${JSON.stringify(`bun module not available: ${args.path}`)});`,
      }));
      build.onLoad({ filter: /.*/, namespace: BUNFS }, (args) => {
        const embedded = modules.get(args.path);
        if (embedded === undefined) {
          return { errors: [{ text: `${args.path} is not a module embedded in the executable` }] };
        }
        progress.embeddedLoaded(embedded.bytes.byteLength);
        if (TEXT_ASSET_PATTERN.test(args.path)) {
          return { loader: "text", contents: decoder.decode(embedded.bytes) };
        }
        if (BINARY_ASSET_PATTERN.test(args.path)) {
          return { loader: "binary", contents: embedded.bytes };
        }

        return {
          loader: "js",
          contents: rewriteBunSource(decoder.decode(embedded.bytes), dirname(args.path)),
        };
      });
      build.onEnd(() => {
        progress.finish();
      });
    },
  };
}

/**
 * Bundles an embedded program for the browser.
 * @param options - The module graph, the shim and package directories, the entry file and esbuild's `build`.
 * @returns The bundle's code, the text assets to publish with it, the specifiers stubbed as missing and esbuild's warnings.
 * @throws When a module of the program imports a path the graph does not hold, or esbuild fails; the message never quotes the program's source.
 */
export async function bundleBrowser(options: BundleOptions): Promise<BundleResult> {
  const modules = new Map<string, BunModule>();
  for (const embedded of options.modules) {
    if (!embedded.name.startsWith(BUNFS_PREFIX)) {
      throw new Error(`embedded module name ${embedded.name} is not under ${BUNFS_PREFIX}`);
    }
    modules.set(embedded.name, embedded);
  }
  const { assets, binaryAssets } = collectEmbeddedAssets(options.modules);
  const missing = new Set<string>();
  const progress = createBundleProgress(modules.size, options.onProgress);
  let result: BuildResult;
  try {
    result = await options.build({
      entryPoints: [options.entryPoint],
      outfile: "cli.browser.mjs",
      write: false,
      bundle: true,
      format: "esm",
      platform: "browser",
      target: "chrome140",
      logLevel: "silent",
      minify: false,
      sourcemap: false,
      conditions: ["browser", "import"],
      mainFields: ["browser", "module", "main"],
      plugins: [createPlugin(modules, options, missing, progress)],
      define: { "import.meta.main": "false" },
      banner: { js: BUNDLE_BANNER },
    });
  } finally {
    progress.cleanup();
  }
  const output = result.outputFiles?.[0];
  if (output === undefined) {
    throw new Error("esbuild produced no output file");
  }

  return {
    code: output.text,
    assets,
    ...(binaryAssets === undefined ? {} : { binaryAssets }),
    missing: [...missing].sort(),
    warnings: result.warnings.map((warning) => warning.text),
  };
}
