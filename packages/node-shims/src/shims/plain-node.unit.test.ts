import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

/** Every shim module under `directory`, tests, test helpers and typings left out. */
function modulesIn(directory: string): readonly string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) return modulesIn(file);

    return entry.name.endsWith(".ts") && !/\.(?:d|test)\.ts$|test-support\.ts$/u.test(entry.name)
      ? [pathToFileURL(file).href]
      : [];
  });
}

/** Imports each module named in its arguments and prints, one to a line, why any could not be loaded; it then exits, whatever the modules left running. */
const IMPORT_EACH = `// Kept before any shim loads, since one of them replaces the global process.
const own = process;
const failed = [];
for (const module of own.argv.slice(1)) await import(module).catch((error) => failed.push(module + ": " + error.message));
own.stdout.write(failed.join("\\n"), () => own.exit(0));`;

describe("the shims outside a bundler", () => {
  // The audit of calls imports shim modules into Node itself, which, unlike a bundler or Vitest, does not resolve a directory import such as "util/".
  it("each load in plain Node", () => {
    const stdout = execFileSync(
      process.execPath,
      ["--input-type=module", "-e", IMPORT_EACH, ...modulesIn(import.meta.dirname)],
      { encoding: "utf8" },
    );

    expect(stdout).toBe("");
  });
});
