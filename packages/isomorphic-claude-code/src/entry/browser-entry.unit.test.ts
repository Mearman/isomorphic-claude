import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/** The specifiers the entry imports, in order. */
function importsOf(file: string): readonly string[] {
  return [...readFileSync(file, "utf8").matchAll(/^import "([^"]+)";$/gmu)].map(
    (match) => match[1] ?? "",
  );
}

describe("the browser entry", () => {
  const imports = importsOf(path.join(import.meta.dirname, "browser-entry.ts"));

  it("installs the early process, then the global process and timers, then the registry, then Bun, then runs the program", () => {
    // `process.ts` only creates the process: the entry must import the module that installs it, or the program's `setTimeout(...).unref()` calls reach the page's numeric timers.
    expect(imports).toEqual([
      "../shims/process-early.ts",
      "../shims/process-global.ts",
      "../shims/registry.ts",
      "../bun/bun-shim.ts",
      "/$bunfs/root/cli",
    ]);
  });
});
