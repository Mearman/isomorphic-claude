import { NODE_SHIMS_ROOT } from "../build/shims-root.ts";
import { build } from "esbuild";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { createShimPack } from "../build/shim-pack.ts";
import { buildSyntheticBinary } from "../build/synthetic-binary.ts";
import { buildInBrowser } from "./browser-build.ts";
import { shimPackSchema } from "../build/pack-types.ts";
import type { ShimPack } from "../build/pack-types.ts";
import { packLayout, withShimPack } from "./pack.ts";

/** A program that uses a shim, an npm polyfill reached through a built-in name and a package of the shims' own. */
const PROGRAM = `
import fs from "node:fs";
import path from "node:path";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import assert from "node:assert";
const build = { VERSION:"1.2.3" };
fs.writeFileSync("/work/x.txt", path.join("a", "b"));
assert.ok(Buffer.from("x").length === 1);
globalThis.__outcome = createHash("sha256").update("x").digest("hex") + build.VERSION;
`;

/**
 * A bundle's code without what differs between the pack and the file system and does not change what the bundle does: the names of files (esbuild's `// path` comments and the keys of its CommonJS wrappers, which reach a sibling package or the workspace's shared package store through `../`), the `"use strict"` directive the repository's tsconfig adds to its TypeScript (the bundle is an ES module, which is strict already) and the interop flag esbuild sets from a package's `type` (it differs only for a CommonJS module that sets `__esModule`, which none of the shims' packages does).
 */
function withoutFileNames(code: string): string {
  return code
    .split("\n")
    .filter((line) => !line.startsWith("// ") && line.trim() !== '"use strict";')
    .join("\n")
    .replaceAll("pack:/pack/", "")
    .replaceAll(/"(?:\.\.\/|packages\/)+(?!node_modules)/g, '"')
    .replaceAll('"node-shims/src/', '"src/')
    .replaceAll(/"(?:\.\.\/)+node_modules\//g, '"node_modules/')
    .replaceAll(/__toESM\((.*), 1\)/g, "__toESM($1)");
}

let pack: ShimPack;

beforeAll(async () => {
  pack = await createShimPack(NODE_SHIMS_ROOT);
});

describe("createShimPack", () => {
  it("makes a pack of the shim and package sources that its own schema accepts", () => {
    expect(shimPackSchema.safeParse(pack).success).toBe(true);
    expect(Object.keys(pack.files)).toContain("/pack/src/shims/fs.ts");
    expect(Object.keys(pack.files).some((file) => file.includes("/node_modules/buffer"))).toBe(
      true,
    );
  });

  it("holds no test or declaration file of the repository", () => {
    expect(Object.keys(pack.files).filter((file) => /\.unit\.test\.|\.d\.ts$/.test(file))).toEqual(
      [],
    );
  });

  it("resolves every recorded import to a file it holds", () => {
    const dangling = Object.values(pack.resolutions).flatMap((table) =>
      Object.values(table).filter((target) => !Object.hasOwn(pack.files, target)),
    );

    expect(dangling).toEqual([]);
  });
});

describe("withShimPack", () => {
  const binary = buildSyntheticBinary({
    layout: "elf-appended",
    modules: [{ name: "/$bunfs/root/cli", contents: PROGRAM }],
  });

  it("builds the same bundle from the pack as from the file system, reading no file of the repository", async () => {
    const fromFiles = await buildInBrowser({
      binary,
      esbuild: build,
      layout: {
        shimDir: path.join(NODE_SHIMS_ROOT, "src", "shims"),
        entryPoint: path.join(NODE_SHIMS_ROOT, "src", "entry", "browser-entry.ts"),
        packageDir: NODE_SHIMS_ROOT,
      },
    });
    const fromPack = await buildInBrowser({
      binary,
      esbuild: withShimPack(build, pack),
      layout: packLayout(),
    });

    expect(fromPack.missing).toEqual(fromFiles.missing);
    expect(fromPack.version).toBe("1.2.3");
    expect(withoutFileNames(fromPack.bundle)).toBe(withoutFileNames(fromFiles.bundle));
  });
});
