import { vanillaExtractPlugin } from "@vanilla-extract/vite-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // The page's styles are .css.ts files, which only this plugin can load.
  plugins: [vanillaExtractPlugin()],
  test: { include: ["src/**/*.unit.test.ts", "src/**/*.unit.test.tsx"], environment: "node" },
});
