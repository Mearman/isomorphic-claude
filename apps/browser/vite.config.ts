import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { vanillaExtractPlugin } from "@vanilla-extract/vite-plugin";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { bundlerSources, createShimPack, shimKeyOf } from "claude-runtime/build/shim-pack.ts";
import { NODE_SHIMS_ROOT } from "claude-runtime/build/shims-root.ts";
import { gatewayRelay } from "./src/server/vite-plugin.ts";

const PAGE_ROOT = resolve(import.meta.dirname, "src/page");
/** The packages the page is built from, found through this app's dependencies on them. */
const RUNTIME_ROOT = dirname(fileURLToPath(import.meta.resolve("claude-runtime/package.json")));
const RUNNER_HTML = resolve(RUNTIME_ROOT, "src/runner/runner.html");
const RUNNER_SCRIPT = resolve(RUNTIME_ROOT, "src/runner/runner.ts");
/** Where the runner frame is served: next to the page, so the page's `/runner.html` finds it. */
const RUNNER_URL = "/runner.html";
const RUNNER_ENTRY = resolve(PAGE_ROOT, "runner.html");

/**
 * Serves `claude-runtime/src/runner/runner.html` as `/runner.html` beside the page. Vite names an HTML entry by its path under the root,
 * which a file outside `src/page` cannot have, so the build reads the file as if it sat in the root and the dev server answers the URL itself.
 */
function runnerFrame(): Plugin {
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
        if (request.url !== RUNNER_URL) {
          next();

          return;
        }
        const source = readFileSync(RUNNER_HTML, "utf8").replace(
          "../runner/runner.ts",
          `/@fs${RUNNER_SCRIPT}`,
        );
        server.transformIndexHtml(RUNNER_URL, source).then((html) => {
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

/** The chat page and the frame that boots one CLI process per run, both built into `dist/page`. */
export default defineConfig({
  root: PAGE_ROOT,
  plugins: [gatewayRelay(), runnerFrame(), shimPack(), vanillaExtractPlugin(), react()],
  server: { host: "127.0.0.1" },
  build: {
    outDir: resolve(import.meta.dirname, "dist/page"),
    emptyOutDir: true,
    // The runner awaits at its top level.
    target: "esnext",
    rolldownOptions: { input: { index: resolve(PAGE_ROOT, "index.html"), runner: RUNNER_ENTRY } },
  },
});
