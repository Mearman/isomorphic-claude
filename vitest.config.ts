import { vanillaExtractPlugin } from "@vanilla-extract/vite-plugin";
import { defineConfig } from "vitest/config";

/**
 * How long one test may run. Vitest's default of five seconds is the time a test takes on an idle machine: this suite renders a DOM, generates RSA keys and starts local servers, all in parallel, and on a loaded host (a shared laptop, a busy runner) a correct test then fails by timeout alone, a different one each run. A test that is really stuck still fails, only later.
 */
const TEST_TIMEOUT_MS = 30_000;

export default defineConfig({
  // The page's styles are .css.ts files, which only this plugin can load.
  plugins: [vanillaExtractPlugin()],
  test: {
    include: [
      "src/**/*.unit.test.ts",
      "src/**/*.unit.test.tsx",
      "packages/*/src/**/*.unit.test.ts",
    ],
    environment: "node",
    testTimeout: TEST_TIMEOUT_MS,
  },
});
