import { NODE_SHIMS_ROOT } from "../build/shims-root.ts";
import { build } from "esbuild";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildSyntheticBinary } from "../build/synthetic-binary.ts";
import { buildInBrowser } from "../latest/browser-build.ts";
import { SYNTHETIC_BANNER, syntheticCliModules } from "./synthetic-cli.ts";

describe("syntheticCliModules", () => {
  it("bundles with the real shims into a program that declares its version, with its banner as an asset and nothing missing", async () => {
    const built = await buildInBrowser({
      binary: buildSyntheticBinary({
        layout: "elf-appended",
        modules: syntheticCliModules("7.7.7"),
      }),
      esbuild: build,
      layout: {
        shimDir: path.join(NODE_SHIMS_ROOT, "src", "shims"),
        entryPoint: path.join(NODE_SHIMS_ROOT, "src", "entry", "browser-entry.ts"),
        packageDir: NODE_SHIMS_ROOT,
      },
    });

    expect(built.version).toBe("7.7.7");
    expect(built.missing).toEqual([]);
    expect(built.assets).toEqual({ "/$bunfs/root/banner.txt": `${SYNTHETIC_BANNER}\n` });
    expect(built.bundle).toContain("/v1/messages");
  });
});
