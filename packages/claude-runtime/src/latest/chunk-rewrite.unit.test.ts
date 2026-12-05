import { describe, expect, it } from "vitest";
import "node-shims/shims/process-early.ts";
import "node-shims/shims/process-global.ts";
import "node-shims/shims/registry.ts";
import { registry as netRegistry } from "node-shims/shims/netstubs.ts";
import { KNOWN_SHIM_EXPORTS } from "./shim-exports.ts";
import {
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
    expect(rewritten.code).toContain('import("/__bunfs__/k1/root/sub/helper.js")');
    expect(rewritten.code).toContain('import("/__bunfs__/k1/__shim__/node%3Acrypto.js")');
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

  it("handles relative resolution with parent traversal and index files", () => {
    const known = new Set(["/$bunfs/root/shared/index.js"]);
    expect(resolveBunfsPath("/$bunfs/root/a/b/c.js", "../../shared", known)).toBe(
      "/$bunfs/root/shared/index.js",
    );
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
