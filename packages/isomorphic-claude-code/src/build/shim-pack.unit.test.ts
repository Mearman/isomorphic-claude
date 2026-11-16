import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sourcesIn } from "./shim-pack.ts";

describe("sourcesIn", () => {
  const directories: string[] = [];

  afterEach(() => {
    for (const directory of directories.splice(0))
      rmSync(directory, { recursive: true, force: true });
  });

  /** A directory holding `files`, each an empty file at its relative path. */
  function tree(files: readonly string[]): string {
    const root = mkdtempSync(path.join(tmpdir(), "pack-"));
    directories.push(root);
    for (const file of files) {
      const full = path.join(root, file);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, "");
    }

    return root;
  }

  it("lists TypeScript sources, recursing into directories", () => {
    const root = tree(["a.ts", "sub/b.ts"]);

    expect(
      sourcesIn(root)
        .map((file) => path.relative(root, file))
        .sort(),
    ).toEqual(["a.ts", "sub/b.ts"]);
  });

  it("leaves out tests and declarations", () => {
    const root = tree(["a.ts", "a.unit.test.ts", "a.d.ts"]);

    expect(sourcesIn(root).map((file) => path.basename(file))).toEqual(["a.ts"]);
  });

  it("leaves out hidden files, such as the AppleDouble files a macOS tar adds beside each file", () => {
    const root = tree(["a.ts", "._a.ts", "sub/._b.ts", "sub/b.ts", ".hidden.ts"]);

    expect(
      sourcesIn(root)
        .map((file) => path.relative(root, file))
        .sort(),
    ).toEqual(["a.ts", "sub/b.ts"]);
  });
});
