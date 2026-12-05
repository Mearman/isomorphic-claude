import { NODE_SHIMS_ROOT } from "./shims-root.ts";
import { build } from "esbuild";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { BunModule } from "./bun-extract.ts";
import { bundleBrowser, rewriteBunSource } from "./bundle.ts";
import type { BundleResult } from "./bundle.ts";

/** A synthetic module of the graph. */
function module(name: string, text: string | Uint8Array, loader = 1): BunModule {
  return {
    name: `/$bunfs/root/${name}`,
    bytes: typeof text === "string" ? new TextEncoder().encode(text) : text,
    loader,
    format: "esm",
  };
}

const PROGRAM = `
import os from "node:os";
import assert from "assert";
import { helper } from "./lib/helper.js";
import note from "./note.txt";
import blob from "./blob.zst";
import stub from "not-a-real-package-for-the-stub";
const required = import.meta.require("node:os");
let stubMessage = "";
try { stub.anything(); } catch (error) { stubMessage = error.message; }
globalThis.__outcome = {
  platform: os.platform(),
  sameModule: required === os || required.platform === os.platform,
  asserted: typeof assert.strictEqual,
  helper: helper(),
  note,
  blob: Array.from(blob),
  dir: import.meta.dir,
  dirname: import.meta.dirname,
  runtimeRequire: require("/$bunfs/root/note.txt"),
  stubMessage,
};
`;

let work = "";
let result: BundleResult;
let runCount = 0;

/** Runs the bundle in this process and returns what the program stored. */
async function run(code: string, assets: BundleResult["assets"]): Promise<Record<string, unknown>> {
  runCount += 1;
  const file = path.join(work, `out-${String(runCount)}.mjs`);
  writeFileSync(file, code);
  Reflect.set(globalThis, "__ASSETS", assets);
  // The bundle targets Chrome 140, whose binary-loader output calls Uint8Array.fromBase64; the Node running the tests may predate it.
  if (!("fromBase64" in Uint8Array)) {
    Reflect.set(
      Uint8Array,
      "fromBase64",
      (text: string) => new Uint8Array(Buffer.from(text, "base64")),
    );
  }
  await import(pathToFileURL(file).href);
  const outcome: unknown = Reflect.get(globalThis, "__outcome");
  if (typeof outcome !== "object" || outcome === null) {
    throw new Error("the program stored no outcome");
  }

  return Object.fromEntries(Object.entries(outcome));
}

beforeAll(async () => {
  work = mkdtempSync(path.join(tmpdir(), "bundle-test-"));
  const shimDir = path.join(work, "shims");
  mkdirSync(shimDir);
  writeFileSync(path.join(shimDir, "os.ts"), 'export const platform = (): string => "shimmed";\n');
  const entry = path.join(work, "entry.ts");
  writeFileSync(entry, 'import "/$bunfs/root/cli";\n');
  result = await bundleBrowser({
    modules: [
      module("cli", PROGRAM),
      module(
        "lib/helper.js",
        'export const helper = () => import.meta.dirname + ":" + import.meta.dir;',
      ),
      module("note.txt", "hello text", 13),
      module("blob.zst", new Uint8Array([1, 2, 3]), 5),
      module("other.md", "# markdown", 13),
    ],
    shimDir,
    entryPoint: entry,
    packageDir: NODE_SHIMS_ROOT,
    build,
  });
});

afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

describe("bundleBrowser", () => {
  it("serves relative imports, text and binary assets and the three rewrites from the in-memory graph", async () => {
    const outcome = await run(result.code, result.assets);
    expect(outcome).toMatchObject({
      helper: "/$bunfs/root/lib:/$bunfs/root/lib",
      note: "hello text",
      blob: [1, 2, 3],
      dir: "/$bunfs/root",
      dirname: "/$bunfs/root",
      runtimeRequire: "hello text",
    });
  });

  it("resolves a built-in module to its shim and an npm-provided one to its package", async () => {
    const outcome = await run(result.code, result.assets);
    expect(outcome).toMatchObject({ platform: "shimmed", sameModule: true, asserted: "function" });
  });

  it("collects the text assets under their virtual ids", () => {
    expect(result.assets).toEqual({
      "/$bunfs/root/note.txt": "hello text",
      "/$bunfs/root/other.md": "# markdown",
    });
  });

  it("replaces a missing package with a stub that throws when used, and reports it", async () => {
    expect(result.missing).toEqual(["not-a-real-package-for-the-stub"]);
    const outcome = await run(result.code, result.assets);
    expect(outcome["stubMessage"]).toBe(
      "not-a-real-package-for-the-stub is not available in the browser shim (not-a-real-package-for-the-stub.anything)",
    );
  });

  it("reports module loading and linking progress when onProgress is provided", async () => {
    const details: string[] = [];
    await bundleBrowser({
      modules: [
        module(
          "cli",
          'import os from "node:os"; import { h } from "./h.js"; globalThis.__x = os.platform() + h();',
        ),
        module("h.js", "export const h = () => 'ok';"),
      ],
      shimDir: path.join(work, "shims"),
      entryPoint: path.join(work, "entry.ts"),
      packageDir: NODE_SHIMS_ROOT,
      build,
      onProgress: (detail) => {
        details.push(detail);
      },
    });

    expect(
      details.some((detail) =>
        /^resolving imports \(\d+ resolved\)$|^transforming modules \(\d+\/2 embedded, \d+\.\d MB, \d+ shims(?:, \d+ imports resolved)?\)$/u.test(
          detail,
        ),
      ),
    ).toBe(true);
    expect(
      details.some((detail) =>
        /^transforming modules \(\d+\/2 embedded, \d+\.\d MB, \d+ shims(?:, \d+ imports resolved)?\)$/u.test(
          detail,
        ),
      ),
    ).toBe(true);
    expect(details.at(-1)).toBe("linking bundle");
  });

  it("rejects an import of a module the graph does not hold", async () => {
    const entry = path.join(work, "entry.ts");
    await expect(
      bundleBrowser({
        modules: [module("cli", 'import "./absent.js";')],
        shimDir: path.join(work, "shims"),
        entryPoint: entry,
        packageDir: NODE_SHIMS_ROOT,
        build,
      }),
    ).rejects.toThrow("/$bunfs/root/absent.js is not a module embedded in the executable");
  });

  it("records unavailable bun:* modules in missing", async () => {
    const built = await bundleBrowser({
      modules: [module("cli", 'import sqlite from "bun:sqlite"; console.log(sqlite);')],
      shimDir: path.join(work, "shims"),
      entryPoint: path.join(work, "entry.ts"),
      packageDir: NODE_SHIMS_ROOT,
      build,
    });

    expect(built.missing).toContain("bun:sqlite");
  });

  it("resolves shimmed bun:jsc imports through SHIM_ALIASES without recording them missing", async () => {
    const shimDir = path.join(work, "shims-bun-jsc");
    mkdirSync(shimDir, { recursive: true });
    writeFileSync(
      path.join(shimDir, "bun-jsc.ts"),
      "export const bunJsc = { noInline: () => undefined };\n",
    );
    const entry = path.join(work, "entry-bun-jsc.ts");
    writeFileSync(entry, 'import "/$bunfs/root/cli";\n');
    const built = await bundleBrowser({
      modules: [
        module("cli", 'import jsc from "bun:jsc"; globalThis.__jsc = typeof jsc.noInline;'),
      ],
      shimDir,
      entryPoint: entry,
      packageDir: NODE_SHIMS_ROOT,
      build,
    });

    expect(built.missing).toEqual([]);
    await run(built.code, built.assets);
    expect(Reflect.get(globalThis, "__jsc")).toBe("function");
  });

  it("rejects a module name outside the virtual file system", async () => {
    await expect(
      bundleBrowser({
        modules: [{ name: "/elsewhere/cli", bytes: new Uint8Array(), loader: 1, format: "esm" }],
        shimDir: path.join(work, "shims"),
        entryPoint: path.join(work, "entry.ts"),
        packageDir: NODE_SHIMS_ROOT,
        build,
      }),
    ).rejects.toThrow("is not under /$bunfs/");
  });
});

describe("rewriteBunSource", () => {
  it("rewrites only import.meta.require, import.meta.dir and import.meta.dirname", () => {
    const text = [
      "import.meta.require('x')",
      "import.meta.require",
      "import.meta.dir",
      "import.meta.dirname",
      "import.meta.url",
      "import.meta.dirs",
      "import.meta.requirement",
    ].join("\n");
    expect(rewriteBunSource(text, "/$bunfs/root")).toBe(
      [
        "require('x')",
        "require",
        '"/$bunfs/root"',
        '"/$bunfs/root"',
        "import.meta.url",
        "import.meta.dirs",
        "import.meta.requirement",
      ].join("\n"),
    );
  });

  it("leaves text without those names unchanged", () => {
    expect(rewriteBunSource("export const a = 1;", "/$bunfs/root")).toBe("export const a = 1;");
  });
});
