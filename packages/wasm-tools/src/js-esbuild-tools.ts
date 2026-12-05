/**
 * Direct `quickjs` (`quickjs-emscripten-core` + `@jitl/quickjs-singlefile-mjs-release-sync`) and `esbuild-wasm` execution engines wired directly to the `providers-contract` VFS.
 */
import variant from "@jitl/quickjs-singlefile-mjs-release-sync";
import * as esbuild from "esbuild-wasm";
import { resolveFrom } from "providers-contract/paths.ts";
import type { AsyncCapability, SyncCapability } from "providers-contract/provider.ts";
import { newQuickJSWASMModuleFromVariant, type QuickJSWASMModule } from "quickjs-emscripten-core";
import { dirnamePosix, snapshotReadVfs, syncFsToReadVfs, type SyncReadVfs } from "./vfs-adapter.ts";

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();
const QJS_EXTENSIONS = ["", ".js", ".mjs", ".cjs", ".json"] as const;

/** Result of running QuickJS or esbuild over a provider VFS. */
export interface ToolRunResult {
  readonly status: number;
  readonly stdout: Uint8Array<ArrayBuffer>;
  readonly stderr: Uint8Array<ArrayBuffer>;
}

let qjsModulePromise: Promise<QuickJSWASMModule> | undefined;
let esbuildInitPromise: Promise<void> | undefined;

/** Loads and caches the single-file QuickJS Wasm module once per realm. */
export async function getQuickJsModule(): Promise<QuickJSWASMModule> {
  qjsModulePromise ??= newQuickJSWASMModuleFromVariant(variant);

  return qjsModulePromise;
}

/** Initialises `esbuild-wasm` once per realm (accepting `wasmURL` or `wasmModule` when running in browsers). */
export async function ensureEsbuildInitialized(
  options: Readonly<{ wasmURL?: string | URL; wasmModule?: WebAssembly.Module }> = {},
): Promise<void> {
  esbuildInitPromise ??= esbuild
    .initialize({
      ...(options.wasmURL === undefined ? {} : { wasmURL: options.wasmURL }),
      ...(options.wasmModule === undefined ? {} : { wasmModule: options.wasmModule }),
    })
    .catch((error: unknown) => {
      if (
        error instanceof Error &&
        error.message.includes('Cannot call "initialize" more than once')
      ) {
        return;
      }
      esbuildInitPromise = undefined;
      throw error;
    });

  return esbuildInitPromise;
}

function resolveIndexInDirectory(vfs: Readonly<SyncReadVfs>, dirPath: string): string | undefined {
  for (const indexFile of ["/index.js", "/index.mjs", "/index.cjs"]) {
    const candidate = `${dirPath === "/" ? "" : dirPath}${indexFile}`;
    try {
      if (vfs.stat(candidate, true).type === "file") return candidate;
    } catch {
      // continue
    }
  }

  return undefined;
}

function resolveVfsModule(
  vfs: Readonly<SyncReadVfs>,
  baseDir: string,
  specifier: string,
): string | undefined {
  const basePath = specifier.startsWith("/") ? specifier : resolveFrom(baseDir, specifier);
  for (const ext of QJS_EXTENSIONS) {
    const candidate = `${basePath}${ext}`;
    try {
      const st = vfs.stat(candidate, true);
      if (st.type === "file") return candidate;
    } catch {
      // try next candidate
    }
  }
  try {
    const st = vfs.stat(basePath, true);
    if (st.type === "directory") return resolveIndexInDirectory(vfs, basePath);
  } catch {
    return undefined;
  }

  return undefined;
}

function readVfsText(vfs: Readonly<SyncReadVfs>, path: string): string | undefined {
  try {
    return DECODER.decode(vfs.readFile(path));
  } catch {
    return undefined;
  }
}

/**
 * Executes JavaScript inside QuickJS Wasm against the provider VFS, capturing `console.log` / `console.error`, supporting `require` across VFS files, and never touching the host filesystem.
 */
export async function runQuickJsOnVfs(
  options: Readonly<{
    fs: AsyncCapability<"fs">;
    syncFs?: SyncCapability<"fs">;
    code?: string;
    file?: string;
    cwd: string;
    env?: Readonly<Record<string, string>>;
    args?: readonly string[];
  }>,
): Promise<ToolRunResult> {
  const cwd = resolveFrom("/", options.cwd);
  const entryPath = options.file === undefined ? undefined : resolveFrom(cwd, options.file);
  const qjs = await getQuickJsModule();
  const vfs =
    options.syncFs !== undefined
      ? syncFsToReadVfs(options.syncFs)
      : await snapshotReadVfs(options.fs, [cwd, ...(entryPath === undefined ? [] : [entryPath])]);

  const source =
    options.code ?? (entryPath === undefined ? undefined : readVfsText(vfs, entryPath));
  if (source === undefined) {
    return {
      status: 1,
      stdout: new Uint8Array(0),
      stderr: ENCODER.encode(
        entryPath === undefined ? "quickjs: missing code or file\n" : `ENOENT: ${entryPath}\n`,
      ),
    };
  }

  const outLines: string[] = [];
  const errLines: string[] = [];
  const runtime = qjs.newRuntime();
  const vm = runtime.newContext();

  try {
    runtime.setModuleLoader((moduleName) => {
      const target = resolveVfsModule(vfs, cwd, moduleName);
      if (target === undefined) return { error: new Error(`Module not found: ${moduleName}`) };
      const text = readVfsText(vfs, target);

      return text ?? { error: new Error(`Unreadable module: ${target}`) };
    });

    const writeOut = vm.newFunction("__hostOut", (handle) => {
      outLines.push(`${vm.getString(handle)}\n`);
    });
    const writeErr = vm.newFunction("__hostErr", (handle) => {
      errLines.push(`${vm.getString(handle)}\n`);
    });
    const readMod = vm.newFunction("__hostResolveRead", (baseHandle, specHandle) => {
      const resolved = resolveVfsModule(vfs, vm.getString(baseHandle), vm.getString(specHandle));
      if (resolved === undefined) return vm.undefined;
      const text = readVfsText(vfs, resolved);
      if (text === undefined) return vm.undefined;
      const obj = vm.newObject();
      vm.setProp(obj, "path", vm.newString(resolved));
      vm.setProp(obj, "code", vm.newString(text));

      return obj;
    });

    vm.setProp(vm.global, "__hostOut", writeOut);
    vm.setProp(vm.global, "__hostErr", writeErr);
    vm.setProp(vm.global, "__hostResolveRead", readMod);
    writeOut.dispose();
    writeErr.dispose();
    readMod.dispose();

    const bootstrap = `
      globalThis.process = {
        cwd: () => ${JSON.stringify(cwd)},
        env: ${JSON.stringify(options.env ?? {})},
        argv: ${JSON.stringify(["qjs", entryPath ?? "-e", ...(options.args ?? [])])},
      };
      globalThis.console = {
        log: (...args) => __hostOut(args.map((a) => typeof a === "string" ? a : JSON.stringify(a)).join(" ")),
        info: (...args) => __hostOut(args.map((a) => typeof a === "string" ? a : JSON.stringify(a)).join(" ")),
        warn: (...args) => __hostErr(args.map((a) => typeof a === "string" ? a : JSON.stringify(a)).join(" ")),
        error: (...args) => __hostErr(args.map((a) => typeof a === "string" ? a : JSON.stringify(a)).join(" ")),
      };
      const __cache = new Map();
      function __makeRequire(fromDir) {
        return function require(spec) {
          const loaded = __hostResolveRead(fromDir, spec);
          if (!loaded) throw new Error("Cannot find module '" + spec + "'");
          if (__cache.has(loaded.path)) return __cache.get(loaded.path).exports;
          if (loaded.path.endsWith(".json")) {
            const parsed = JSON.parse(loaded.code);
            __cache.set(loaded.path, { exports: parsed });
            return parsed;
          }
          const mod = { exports: {} };
          __cache.set(loaded.path, mod);
          const slash = loaded.path.lastIndexOf("/");
          const dir = slash <= 0 ? "/" : loaded.path.slice(0, slash);
          const fn = new Function("exports", "require", "module", "__filename", "__dirname", loaded.code);
          fn(mod.exports, __makeRequire(dir), mod, loaded.path, dir);
          return mod.exports;
        };
      }
      globalThis.require = __makeRequire(${JSON.stringify(entryPath === undefined ? cwd : dirnamePosix(entryPath))});
    `;

    const bootResult = vm.evalCode(bootstrap, "<bootstrap>");
    if (bootResult.error !== undefined) {
      const msg: unknown = vm.dump(bootResult.error);
      bootResult.error.dispose();
      throw new Error(typeof msg === "string" ? msg : JSON.stringify(msg));
    }
    bootResult.value.dispose();

    const evalResult = vm.evalCode(source, entryPath ?? "<eval>");
    if (evalResult.error !== undefined) {
      const dumped: unknown = vm.dump(evalResult.error);
      evalResult.error.dispose();
      const text =
        typeof dumped === "object" && dumped !== null && "message" in dumped
          ? String(Reflect.get(dumped, "message"))
          : String(dumped);
      errLines.push(`${text}\n`);

      return {
        status: 1,
        stdout: ENCODER.encode(outLines.join("")),
        stderr: ENCODER.encode(errLines.join("")),
      };
    }
    evalResult.value.dispose();

    return {
      status: 0,
      stdout: ENCODER.encode(outLines.join("")),
      stderr: ENCODER.encode(errLines.join("")),
    };
  } finally {
    vm.dispose();
    runtime.dispose();
  }
}

const ESBUILD_EXTENSIONS = [
  "",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
] as const;

function loaderForPath(filepath: string): esbuild.Loader {
  if (filepath.endsWith(".tsx")) return "tsx";
  if (filepath.endsWith(".ts") || filepath.endsWith(".mts") || filepath.endsWith(".cts"))
    return "ts";
  if (filepath.endsWith(".jsx")) return "jsx";
  if (filepath.endsWith(".json")) return "json";
  if (filepath.endsWith(".css")) return "css";

  return "js";
}

async function resolveEsbuildVfsPath(
  fs: Readonly<AsyncCapability<"fs">>,
  candidateBase: string,
): Promise<string | undefined> {
  const candidates = ESBUILD_EXTENSIONS.map((ext) => `${candidateBase}${ext}`);
  const checks = await Promise.all(
    candidates.map(async (path) => {
      try {
        const st = await fs.stat({ path, follow: true });

        return st.type === "file" ? path : undefined;
      } catch {
        return undefined;
      }
    }),
  );

  return checks.find((found) => found !== undefined);
}

/**
 * Bundles or transforms modules directly on the provider VFS using `esbuild-wasm` (`write: false` into memory, optionally writing `outfile` / `outdir` back onto `fs`).
 */
export async function runEsbuildOnVfs(
  options: Readonly<{
    fs: AsyncCapability<"fs">;
    entryPoints: readonly string[];
    cwd: string;
    outfile?: string;
    outdir?: string;
    bundle?: boolean;
    format?: "esm" | "cjs" | "iife";
    minify?: boolean;
    wasmURL?: string | URL;
    wasmModule?: WebAssembly.Module;
  }>,
): Promise<{
  readonly outputFiles: readonly Readonly<{ path: string; text: string; contents: Uint8Array }>[];
  readonly warnings: readonly esbuild.Message[];
}> {
  await ensureEsbuildInitialized({
    ...(options.wasmURL === undefined ? {} : { wasmURL: options.wasmURL }),
    ...(options.wasmModule === undefined ? {} : { wasmModule: options.wasmModule }),
  });
  const cwd = resolveFrom("/", options.cwd);

  const vfsPlugin: esbuild.Plugin = {
    name: "wasm-tools-vfs",
    setup: (build) => {
      build.onResolve({ filter: /.*/ }, async (args) => {
        const base = args.resolveDir === "" ? cwd : args.resolveDir;
        const raw = args.path.startsWith("/") ? args.path : resolveFrom(base, args.path);
        const resolved = await resolveEsbuildVfsPath(options.fs, raw);
        if (resolved !== undefined) return { path: resolved, namespace: "vfs" };
        if (args.path.startsWith(".") || args.path.startsWith("/")) {
          return { errors: [{ text: `Could not resolve "${args.path}" from "${base}"` }] };
        }

        return { external: true };
      });

      build.onLoad({ filter: /.*/, namespace: "vfs" }, async (args) => {
        const contents = await options.fs.readFile({ path: args.path });

        return {
          contents,
          loader: loaderForPath(args.path),
          resolveDir: dirnamePosix(args.path),
        };
      });
    },
  };

  const result = await esbuild.build({
    entryPoints: options.entryPoints.map((entry) => resolveFrom(cwd, entry)),
    bundle: options.bundle ?? true,
    format: options.format ?? "esm",
    minify: options.minify ?? false,
    write: false,
    ...(options.outfile === undefined ? {} : { outfile: resolveFrom(cwd, options.outfile) }),
    ...(options.outdir === undefined ? {} : { outdir: resolveFrom(cwd, options.outdir) }),
    plugins: [vfsPlugin],
  });

  if (options.outfile !== undefined || options.outdir !== undefined) {
    await Promise.all(
      result.outputFiles.map(async (out) => {
        await options.fs.mkdir({ path: dirnamePosix(out.path), recursive: true });
        const outBytes = new Uint8Array(out.contents.byteLength);
        outBytes.set(out.contents);
        await options.fs.writeFile({ path: out.path, data: outBytes, flag: "w" });
      }),
    );
  }

  return { outputFiles: result.outputFiles, warnings: result.warnings };
}
