import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { vanillaExtractPlugin } from "@vanilla-extract/vite-plugin";
import react from "@vitejs/plugin-react";
import { build as esbuildBuild, type Plugin as EsbuildPlugin } from "esbuild";
import { defineConfig, type Plugin } from "vite";
import { SHIM_ALIASES } from "claude-runtime/build/bundle.ts";
import { bundlerSources, createShimPack, shimKeyOf } from "claude-runtime/build/shim-pack.ts";
import { NODE_SHIMS_ROOT } from "claude-runtime/build/shims-root.ts";
import { resolveAppVersion } from "./src/cli/app-version.ts";
import { APP_VERSION_FILE } from "./src/page/app-version.ts";
import { gatewayRelay } from "./src/server/vite-plugin.ts";

/** Base path the built site is served under: `/` locally, or `/<repo>/` on GitHub Pages via `BASE_PATH`. */
function normalizeBasePath(raw: string | undefined): string {
  if (raw === undefined || raw === "") return "/";
  const leading = raw.startsWith("/") ? raw : `/${raw}`;

  return leading.endsWith("/") ? leading : `${leading}/`;
}

const BASE_PATH = normalizeBasePath(process.env["BASE_PATH"]);

const PAGE_ROOT = resolve(import.meta.dirname, "src/page");
/** The packages the page is built from, found through this app's dependencies on them. */
const RUNTIME_ROOT = dirname(fileURLToPath(import.meta.resolve("claude-runtime/package.json")));
const RUNNER_HTML = resolve(RUNTIME_ROOT, "src/runner/runner.html");
const RUNNER_SCRIPT = resolve(RUNTIME_ROOT, "src/runner/runner.ts");
/** Where the runner frame is served: next to the page, so `<base>runner.html` finds it. */
const RUNNER_URL = "/runner.html";
const RUNNER_ENTRY = resolve(PAGE_ROOT, "runner.html");

/**
 * Serves `claude-runtime/src/runner/runner.html` as `<base>runner.html` beside the page. Vite names an HTML entry by its path under the root,
 * which a file outside `src/page` cannot have, so the build reads the file as if it sat in the root and the dev server answers the URL itself.
 */
function runnerFrame(base: string): Plugin {
  const runnerPathname = `${base}runner.html`;

  return {
    name: "runner-frame",
    resolveId(id) {
      return id === RUNNER_ENTRY ? id : undefined;
    },
    load(id) {
      return id === RUNNER_ENTRY
        ? readFileSync(RUNNER_HTML, "utf8").replace("../runner/runner.ts", RUNNER_SCRIPT)
        : undefined;
    },
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const pathname = (request.url ?? "").split("?", 1)[0];
        if (pathname !== runnerPathname && pathname !== RUNNER_URL) {
          next();

          return;
        }
        const source = readFileSync(RUNNER_HTML, "utf8").replace(
          "../runner/runner.ts",
          `/@fs${RUNNER_SCRIPT}`,
        );
        server.transformIndexHtml(runnerPathname, source).then((html) => {
          response.setHeader("content-type", "text/html");
          response.end(html);
        }, next);
      });
    },
  };
}

/** The id of the module that carries the pack of shim and package sources. */
const SHIM_PACK_ID = "virtual:shim-pack";
/** Vite's marker for a module that is not a file. */
const VIRTUAL_PREFIX = "\0";

/**
 * Serves `virtual:shim-pack`: the shims, the entry and the npm packages they import, as the data the in-browser build reads in place of a file system (`src/latest/pack.ts`). The page imports it only when latest mode first needs it, so it is a chunk of its own.
 */
function shimPack(): Plugin {
  return {
    name: "shim-pack",
    resolveId(id) {
      return id === SHIM_PACK_ID ? `${VIRTUAL_PREFIX}${SHIM_PACK_ID}` : undefined;
    },
    async load(id) {
      if (id !== `${VIRTUAL_PREFIX}${SHIM_PACK_ID}`) return undefined;

      const pack = await createShimPack(NODE_SHIMS_ROOT);

      return `export default ${JSON.stringify(pack)};\nexport const shimKey = ${JSON.stringify(shimKeyOf(pack, bundlerSources()))};`;
    },
  };
}

const COI_WORKER_SOURCE = resolve(PAGE_ROOT, "coi-serviceworker.ts");
const COI_WORKER_FILE = "coi-serviceworker.js";
const SHIM_PRELUDE_ENTRY = resolve(NODE_SHIMS_ROOT, "src/entry/shim-prelude.ts");
const SHIM_PRELUDE_FILE = "shim-prelude.js";

/** Maps `node:<builtin>` imports inside `node-shims` (such as `bun-shim.ts`) back to the shim source files when building `shim-prelude.js`. */
function nodeBuiltinShimPlugin(): EsbuildPlugin {
  const shimsDir = resolve(NODE_SHIMS_ROOT, "src/shims");

  return {
    name: "node-builtin-shims",
    setup(builder) {
      builder.onResolve({ filter: /^node:/ }, (args) => {
        const name = args.path.slice("node:".length);
        const alias = SHIM_ALIASES[name];
        if (alias === undefined) return undefined;
        const [file = ""] = alias.split("#");

        return { path: resolve(shimsDir, file) };
      });
    },
  };
}

/**
 * Compiles `coi-serviceworker.ts` (including `extractBunGraph` and `chunk-rewrite` with `es-module-lexer`) to a standalone IIFE script served/emitted beside `index.html`.
 */
function coiServiceWorker(base: string): Plugin {
  const pathname = `${base}${COI_WORKER_FILE}`;
  const compile = async (): Promise<string> => {
    const result = await esbuildBuild({
      entryPoints: [COI_WORKER_SOURCE],
      bundle: true,
      write: false,
      format: "iife",
      platform: "browser",
      target: "es2023",
      conditions: ["browser", "import"],
      mainFields: ["browser", "module", "main"],
    });
    const code = result.outputFiles[0]?.text;
    if (code === undefined) throw new Error("esbuild produced no coi-serviceworker output");

    return code;
  };

  return {
    name: "coi-serviceworker",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const requested = (request.url ?? "").split("?", 1)[0];
        if (requested !== pathname && requested !== `/${COI_WORKER_FILE}`) {
          next();

          return;
        }
        compile().then((code) => {
          response.setHeader("content-type", "text/javascript; charset=utf-8");
          response.end(code);
        }, next);
      });
    },
    async generateBundle() {
      this.emitFile({ type: "asset", fileName: COI_WORKER_FILE, source: await compile() });
    },
  };
}

/**
 * Compiles `packages/node-shims/src/entry/shim-prelude.ts` to standalone browser ESM and serves/emits it beside `index.html` as `shim-prelude.js` for multi-chunk native ESM loading.
 */
function shimPrelude(base: string): Plugin {
  const pathname = `${base}${SHIM_PRELUDE_FILE}`;
  const compile = async (): Promise<string> => {
    const result = await esbuildBuild({
      entryPoints: [SHIM_PRELUDE_ENTRY],
      absWorkingDir: NODE_SHIMS_ROOT,
      bundle: true,
      write: false,
      format: "esm",
      platform: "browser",
      target: "chrome140",
      conditions: ["browser", "import"],
      mainFields: ["browser", "module", "main"],
      plugins: [nodeBuiltinShimPlugin()],
    });
    const code = result.outputFiles[0]?.text;
    if (code === undefined) throw new Error("esbuild produced no shim-prelude output");

    return code;
  };

  return {
    name: "shim-prelude",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const requested = (request.url ?? "").split("?", 1)[0];
        if (requested !== pathname && requested !== `/${SHIM_PRELUDE_FILE}`) {
          next();

          return;
        }
        compile().then((code) => {
          response.setHeader("content-type", "text/javascript; charset=utf-8");
          response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
          response.end(code);
        }, next);
      });
    },
    async generateBundle() {
      this.emitFile({ type: "asset", fileName: SHIM_PRELUDE_FILE, source: await compile() });
    },
  };
}

const APP_VERSION_ID = "virtual:app-version";

/**
 * Exposes `virtual:app-version` to the page bundle and serves/emits `app-version.json` beside `index.html` for live version-check polling.
 */
function appVersion(base: string): Plugin {
  const info = resolveAppVersion();
  const serialized = `${JSON.stringify(info, null, 2)}\n`;
  const pathname = `${base}${APP_VERSION_FILE}`;

  return {
    name: "app-version",
    resolveId(id) {
      return id === APP_VERSION_ID ? `${VIRTUAL_PREFIX}${APP_VERSION_ID}` : undefined;
    },
    load(id) {
      if (id !== `${VIRTUAL_PREFIX}${APP_VERSION_ID}`) return undefined;

      return `export default ${JSON.stringify(info)};`;
    },
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const requested = (request.url ?? "").split("?", 1)[0];
        if (requested !== pathname && requested !== `/${APP_VERSION_FILE}`) {
          next();

          return;
        }
        response.setHeader("content-type", "application/json; charset=utf-8");
        response.setHeader("cache-control", "no-store");
        response.end(serialized);
      });
    },
    generateBundle() {
      this.emitFile({ type: "asset", fileName: APP_VERSION_FILE, source: serialized });
    },
  };
}

/** The chat page and the frame that boots one CLI process per run, both built into `dist/page`. */
export default defineConfig({
  base: BASE_PATH,
  root: PAGE_ROOT,
  plugins: [
    gatewayRelay(),
    runnerFrame(BASE_PATH),
    coiServiceWorker(BASE_PATH),
    shimPrelude(BASE_PATH),
    appVersion(BASE_PATH),
    shimPack(),
    vanillaExtractPlugin(),
    react(),
  ],
  server: { host: "127.0.0.1" },
  build: {
    outDir: resolve(import.meta.dirname, "dist/page"),
    emptyOutDir: true,
    // The runner awaits at its top level.
    target: "esnext",
    rolldownOptions: { input: { index: resolve(PAGE_ROOT, "index.html"), runner: RUNNER_ENTRY } },
  },
});
