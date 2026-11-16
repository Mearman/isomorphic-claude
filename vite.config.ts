import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { vanillaExtractPlugin } from "@vanilla-extract/vite-plugin";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const PAGE_ROOT = resolve(import.meta.dirname, "src/page");
const RUNNER_HTML = resolve(import.meta.dirname, "src/runner/runner.html");
const RUNNER_SCRIPT = resolve(import.meta.dirname, "src/runner/runner.ts");
/** Where the runner frame is served: next to the page, so the page's `/runner.html` finds it. */
const RUNNER_URL = "/runner.html";
const RUNNER_ENTRY = resolve(PAGE_ROOT, "runner.html");

/**
 * Serves `src/runner/runner.html` as `/runner.html` beside the page. Vite names an HTML entry by its path under the root,
 * which a file outside `src/page` cannot have, so the build reads the file as if it sat in the root and the dev server answers the URL itself.
 */
function runnerFrame(): Plugin {
  return {
    name: "runner-frame",
    resolveId(id) {
      return id === RUNNER_ENTRY ? id : undefined;
    },
    load(id) {
      return id === RUNNER_ENTRY ? readFileSync(RUNNER_HTML, "utf8") : undefined;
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

/** The chat page and the frame that boots one CLI process per run, both built into `dist/page`. */
export default defineConfig({
  root: PAGE_ROOT,
  plugins: [runnerFrame(), vanillaExtractPlugin(), react()],
  server: { host: "127.0.0.1" },
  build: {
    outDir: resolve(import.meta.dirname, "dist/page"),
    emptyOutDir: true,
    // The runner awaits at its top level.
    target: "esnext",
    rolldownOptions: { input: { index: resolve(PAGE_ROOT, "index.html"), runner: RUNNER_ENTRY } },
  },
});
