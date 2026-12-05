import { describe, expect, it } from "vitest";
import "node-shims/shims/process-early.ts";
import "node-shims/shims/process-global.ts";
import "node-shims/shims/registry.ts";
import { registry as netRegistry } from "node-shims/shims/netstubs.ts";
import { KNOWN_SHIM_EXPORTS } from "./shim-exports.ts";
import {
  createCycleSafeHoistDecider,
  initChunkLexer,
  isValidExportName,
  renderAssetModule,
  renderShimModule,
  resolveBunfsPath,
  rewriteChunkModule,
} from "./chunk-rewrite.ts";

describe("KNOWN_SHIM_EXPORTS", () => {
  it("stays in sync with every live node-shims module and netstub export", () => {
    const modules = globalThis.__NODE_MODULES ?? {};
    const combined: Record<string, object> = {
      ...modules,
      ...netRegistry,
    };

    for (const [name, mod] of Object.entries(combined)) {
      const listed = KNOWN_SHIM_EXPORTS[name];
      expect(listed, `missing KNOWN_SHIM_EXPORTS entry for ${name}`).toBeDefined();
      const listedSet = new Set(listed);
      for (const key of Object.keys(mod)) {
        if (!isValidExportName(key)) continue;
        expect(listedSet.has(key), `missing export ${name}.${key} in KNOWN_SHIM_EXPORTS`).toBe(
          true,
        );
      }
    }
  });
});

describe("rewriteChunkModule", () => {
  it("rewrites static, re-export, dynamic, bare shim, and import.meta expressions", async () => {
    await initChunkLexer();
    const knownModules = new Set([
      "/$bunfs/root/cli",
      "/$bunfs/root/chunk-a.js",
      "/$bunfs/root/sub/helper.js",
      "/$bunfs/root/chunk-req.js",
      "/$bunfs/root/note.txt",
    ]);
    const knownEsmModules = new Set([
      "/$bunfs/root/cli",
      "/$bunfs/root/chunk-a.js",
      "/$bunfs/root/sub/helper.js",
      "/$bunfs/root/chunk-req.js",
    ]);

    const source = [
      'import { a } from "/$bunfs/root/chunk-a.js";',
      'import { helper } from "./sub/helper";',
      'export { x as y } from "./chunk-a.js";',
      'import fs, { lstatSync as ls } from "node:fs";',
      'import { ADDRCONFIG, promises as dnsPromises } from "dns";',
      'import ws from "ws";',
      'const modPromise = import("./sub/helper.js");',
      'const cryptoPromise = import("node:crypto");',
      'const dyn = import.meta.require("/$bunfs/root/chunk-req.js");',
      'const dynAgain = import.meta.require("./chunk-req");',
      "const aliasedReq = import.meta.require;",
      'const txt = import.meta.require("/$bunfs/root/note.txt");',
      "const meta = { dir: import.meta.dir, dirname: import.meta.dirname, url: import.meta.url, main: import.meta.main };",
      "export { a, helper, fs, ls, ADDRCONFIG, dnsPromises, ws, modPromise, cryptoPromise, dyn, dynAgain, aliasedReq, txt, meta };",
    ].join("\n");

    const rewritten = rewriteChunkModule({
      source,
      modulePath: "/$bunfs/root/cli",
      basePrefix: "/__bunfs__/k1/",
      shimPrefix: "/__bunfs__/k1/__shim__",
      knownModules,
      knownEsmModules,
    });

    expect(rewritten.code).toContain(
      'import * as __bun_req_0 from "/__bunfs__/k1/root/chunk-req.js";',
    );
    expect(rewritten.code).toContain('import { a } from "/__bunfs__/k1/root/chunk-a.js";');
    expect(rewritten.code).toContain('import { helper } from "/__bunfs__/k1/root/sub/helper.js";');
    expect(rewritten.code).toContain('export { x as y } from "/__bunfs__/k1/root/chunk-a.js";');
    // `lstatSync` is in KNOWN_SHIM_EXPORTS["fs"], so no extra ?e= variant is needed.
    expect(rewritten.code).toContain(
      'import fs, { lstatSync as ls } from "/__bunfs__/k1/__shim__/node%3Afs.js";',
    );
    // `ADDRCONFIG` is not in KNOWN_SHIM_EXPORTS["dns"], so it is requested via ?e=.
    expect(rewritten.code).toContain(
      'import { ADDRCONFIG, promises as dnsPromises } from "/__bunfs__/k1/__shim__/dns.js?e=ADDRCONFIG";',
    );
    expect(rewritten.code).toContain('import ws from "/__bunfs__/k1/__shim__/ws.js";');
    expect(rewritten.code).toContain(
      'globalThis.__BUN_AFTER_IMPORT(import("/__bunfs__/k1/root/sub/helper.js"))',
    );
    expect(rewritten.code).toContain(
      'globalThis.__BUN_AFTER_IMPORT(import("/__bunfs__/k1/__shim__/node%3Acrypto.js"))',
    );
    expect(rewritten.code).toContain("const dyn = __bun_req_0;");
    expect(rewritten.code).toContain("const dynAgain = __bun_req_0;");
    expect(rewritten.code).toContain("const aliasedReq = require;");
    expect(rewritten.code).toContain('const txt = require("/$bunfs/root/note.txt");');
    expect(rewritten.code).toContain('dir: "/$bunfs/root"');
    expect(rewritten.code).toContain('dirname: "/$bunfs/root"');
    expect(rewritten.code).toContain('url: "file:///$bunfs/root/cli"');
    expect(rewritten.code).toContain("main: false");
    expect(rewritten.missing).toEqual(["ws"]);
  });

  it("defers cycle-forming import.meta.require targets once and wraps non-literal and nested dynamic imports", async () => {
    await initChunkLexer();
    const known = new Set([
      "/$bunfs/root/a.js",
      "/$bunfs/root/b.js",
      "/$bunfs/root/c.js",
      "/$bunfs/root/d.js",
    ]);
    const source = [
      "const target = './b.js';",
      "const dynExpr = import(target);",
      'const nested = import(await import("./c.js"));',
      'const getC = () => import.meta.require("./c.js");',
      'const getCAgain = () => import.meta.require("/$bunfs/root/c.js");',
      'const getD = () => import.meta.require("./d.js");',
      "export { dynExpr, nested, getC, getCAgain, getD };",
    ].join("\n");

    const rewritten = rewriteChunkModule({
      source,
      modulePath: "/$bunfs/root/a.js",
      basePrefix: "/__bunfs__/k1/",
      shimPrefix: "/__bunfs__/k1/__shim__",
      knownModules: known,
      shouldHoistRequire: (resolved, topLevel) => topLevel || resolved !== "/$bunfs/root/c.js",
    });

    expect(rewritten.code).toContain('import * as __bun_req_0 from "/__bunfs__/k1/root/d.js";');
    expect(rewritten.code).not.toContain('import * as __bun_req_1 from "/__bunfs__/k1/root/c.js"');
    expect(rewritten.code).toContain(
      "const dynExpr = globalThis.__BUN_AFTER_IMPORT(import(target));",
    );
    expect(rewritten.code).toContain(
      'const nested = globalThis.__BUN_AFTER_IMPORT(import(await globalThis.__BUN_AFTER_IMPORT(import("/__bunfs__/k1/root/c.js"))));',
    );
    expect(rewritten.code).toContain(
      'const getC = () => globalThis.__BUN_REQUIRE("/$bunfs/root/c.js");',
    );
    expect(rewritten.code).toContain(
      'const getCAgain = () => globalThis.__BUN_REQUIRE("/$bunfs/root/c.js");',
    );
    expect(rewritten.code).toContain("const getD = () => __bun_req_0;");
    expect(
      rewritten.code.match(
        /globalThis\.__BUN_DEFER_REQUIRE\?\.\("\/\$bunfs\/root\/c\.js", "\/__bunfs__\/k1\/root\/c\.js"\);/gu,
      ),
    ).toHaveLength(1);
  });

  it("hoists synchronous top-level requires even on a cycle and hoists mixed top-level + lazy targets together", async () => {
    await initChunkLexer();
    const known = new Set(["/$bunfs/root/a.js", "/$bunfs/root/top.js", "/$bunfs/root/lazy.js"]);
    const decider = createCycleSafeHoistDecider({
      readSource: (path) =>
        path === "/$bunfs/root/top.js"
          ? 'import "./a.js"; export const topVal = 1;'
          : path === "/$bunfs/root/lazy.js"
            ? 'import "./a.js"; export const lazyVal = 2;'
            : undefined,
      knownModules: known,
    });

    const source = [
      'const eager = import.meta.require("./top.js").topVal;',
      'const eagerLater = () => import.meta.require("./top.js").topVal;',
      'const lazyOnly = () => import.meta.require("./lazy.js").lazyVal;',
      "export { eager, eagerLater, lazyOnly };",
    ].join("\n");

    const calls: [string, boolean][] = [];
    const rewritten = rewriteChunkModule({
      source,
      modulePath: "/$bunfs/root/a.js",
      basePrefix: "/__bunfs__/k1/",
      shimPrefix: "/__bunfs__/k1/__shim__",
      knownModules: known,
      shouldHoistRequire: (resolved, topLevel) => {
        calls.push([resolved, topLevel]);

        return decider("/$bunfs/root/a.js", resolved, topLevel);
      },
    });

    expect(calls).toEqual([
      ["/$bunfs/root/top.js", true],
      ["/$bunfs/root/lazy.js", false],
    ]);
    expect(rewritten.code).toContain('import * as __bun_req_0 from "/__bunfs__/k1/root/top.js";');
    expect(rewritten.code).toContain("const eager = __bun_req_0.topVal;");
    expect(rewritten.code).toContain("const eagerLater = () => __bun_req_0.topVal;");
    expect(rewritten.code).toContain(
      'const lazyOnly = () => globalThis.__BUN_REQUIRE("/$bunfs/root/lazy.js").lazyVal;',
    );
  });

  it("handles relative resolution with parent traversal and index files", () => {
    const known = new Set(["/$bunfs/root/shared/index.js"]);
    expect(resolveBunfsPath("/$bunfs/root/a/b/c.js", "../../shared", known)).toBe(
      "/$bunfs/root/shared/index.js",
    );
  });
});

describe("createCycleSafeHoistDecider", () => {
  it("allows acyclic requires and blocks direct, transitive, self, and cross-hoist cycles", async () => {
    await initChunkLexer();
    const sources = new Map<string, string>([
      ["/$bunfs/root/a.js", 'import { b } from "./b.js"; export const a = b;'],
      ["/$bunfs/root/b.js", 'import { c } from "./c.js"; export const b = c;'],
      ["/$bunfs/root/c.js", "export const c = 1;"],
      ["/$bunfs/root/x.js", "export const x = 2;"],
      ["/$bunfs/root/y.js", 'export { x } from "./x.js";'],
    ]);
    const decider = createCycleSafeHoistDecider({
      readSource: (path) => sources.get(path),
      knownModules: new Set([...sources.keys(), "/$bunfs/root/asset.json"]),
    });

    // Self-require is always deferred.
    expect(decider("/$bunfs/root/a.js", "/$bunfs/root/a.js")).toBe(false);
    // Transitive cycle: A -> B -> C statically, so C -> A must defer, while C -> X can hoist.
    expect(decider("/$bunfs/root/c.js", "/$bunfs/root/a.js")).toBe(false);
    expect(decider("/$bunfs/root/c.js", "/$bunfs/root/a.js")).toBe(false);
    expect(decider("/$bunfs/root/c.js", "/$bunfs/root/x.js")).toBe(true);
    expect(decider("/$bunfs/root/c.js", "/$bunfs/root/x.js")).toBe(true);
    // Because C -> X is now hoisted and Y statically re-exports X, hoisting X -> B would close C -> X -> B -> C.
    expect(decider("/$bunfs/root/x.js", "/$bunfs/root/b.js")).toBe(false);
    // Reversing edge X -> Y violates Y -> X static re-export.
    expect(decider("/$bunfs/root/x.js", "/$bunfs/root/y.js")).toBe(false);
    // Acyclic Y -> A is safe.
    expect(decider("/$bunfs/root/y.js", "/$bunfs/root/a.js")).toBe(true);
    // Top-level A -> C overrides static C cycle and records A -> C so subsequent lazy checks detect cycles through it.
    expect(decider("/$bunfs/root/c.js", "/$bunfs/root/x.js")).toBe(true);
    expect(decider("/$bunfs/root/y.js", "/$bunfs/root/a.js", true)).toBe(true);
    expect(decider("/$bunfs/root/x.js", "/$bunfs/root/y.js", false)).toBe(false);
    // Explicit top-level promotion overrides an earlier lazy deferral and registers the hoisted edge.
    expect(decider("/$bunfs/root/c.js", "/$bunfs/root/a.js", true)).toBe(true);
    expect(decider("/$bunfs/root/a.js", "/$bunfs/root/c.js", false)).toBe(false);
  });
});

describe("renderShimModule and renderAssetModule", () => {
  it("renders known and requested named exports alongside default export", () => {
    const js = renderShimModule("dns", ["ADDRCONFIG", "default", "for"]);
    expect(js).toContain('const __m = globalThis.__BUN_LOAD_SHIM("dns");');
    expect(js).toContain("export default __m;");
    expect(js).toContain('export const lookup = __m["lookup"];');
    expect(js).toContain('export const ADDRCONFIG = __m["ADDRCONFIG"];');
    expect(js).not.toContain("export const default");
    expect(js).not.toContain("export const for");
  });

  it("renders unavailable bun:* modules with export placeholders and runtime throw", () => {
    const js = renderShimModule("bun:sqlite", ["Database"]);
    expect(js).toContain("export let Database;");
    expect(js).toContain('throw new Error("bun module not available: bun:sqlite");');
  });

  it("renders text, json, and binary asset modules", () => {
    expect(renderAssetModule("/$bunfs/root/note.txt", new TextEncoder().encode("hi"))).toBe(
      'export default "hi";\n',
    );
    expect(renderAssetModule("/$bunfs/root/cfg.json", new TextEncoder().encode('{"a":1}'))).toBe(
      'export default {"a":1};\n',
    );
    const binJs = renderAssetModule("/$bunfs/root/blob.zst", new Uint8Array([1, 2, 3]));
    expect(binJs).toContain('atob("AQID")');
    expect(binJs).toContain("export default __bytes;");
  });
});
