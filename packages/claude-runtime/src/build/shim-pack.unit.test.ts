import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bundlerSources, shimKeyOf, sourcesIn } from "./shim-pack.ts";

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

describe("shimKeyOf", () => {
  const pack = { files: { "/a.ts": "a" }, resolutions: { "/a.ts": { b: "/b.ts" } } };

  it("is sixteen hex digits and the same for the same inputs", () => {
    expect(shimKeyOf(pack, ["bundler"])).toMatch(/^[0-9a-f]{16}$/);
    expect(shimKeyOf(pack, ["bundler"])).toBe(shimKeyOf(pack, ["bundler"]));
  });

  it("changes when a shim file, a recorded resolution or a bundler source changes", () => {
    const key = shimKeyOf(pack, ["bundler"]);

    expect(shimKeyOf({ ...pack, files: { "/a.ts": "a2" } }, ["bundler"])).not.toBe(key);
    expect(shimKeyOf({ ...pack, resolutions: {} }, ["bundler"])).not.toBe(key);
    expect(shimKeyOf(pack, ["bundler2"])).not.toBe(key);
  });
});

describe("bundlerSources", () => {
  it("reads the sources that decide what a bundle contains", () => {
    const sources = bundlerSources();

    expect(sources).toHaveLength(6);
    expect(sources.every((text) => text.length > 0)).toBe(true);
  });
});
