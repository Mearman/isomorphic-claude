import { defineConfig } from "vitest/config";
import { vanillaExtractPlugins } from "./apps/browser/vanilla-extract.ts";

/**
 * How long one test, and one hook, may run. Vitest's default of five seconds is the time a test takes on an idle machine: this suite renders a DOM, generates RSA keys and starts local servers, all in parallel, and on a loaded host (a shared laptop, a busy runner) a correct test then fails by timeout alone, a different one each run. A hook does the same work as a test (the contract suite starts a provider and a bridge in `beforeEach`), and Vitest gives it its own ten second default, so it needs the same allowance or a test that is within its own limit still fails in its hook. A test that is really stuck still fails, only later.
 */
const TEST_TIMEOUT_MS = 30_000;

export default defineConfig({
  // The page's styles are .css.ts files, which only this plugin can load.
  plugins: [...vanillaExtractPlugins()],
  test: {
    include: ["apps/*/src/**/*.unit.test.{ts,tsx}", "packages/*/src/**/*.unit.test.ts"],
    environment: "node",
    setupFiles: ["apps/browser/src/page/testing/jsdom-setup.ts"],
    testTimeout: TEST_TIMEOUT_MS,
    hookTimeout: TEST_TIMEOUT_MS,
  },
});
