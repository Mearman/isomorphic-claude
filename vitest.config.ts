import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { include: ["src/**/*.unit.test.ts", "src/**/*.unit.test.tsx"], environment: "node" },
});
