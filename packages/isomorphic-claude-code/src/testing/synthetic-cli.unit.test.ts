import { build } from "esbuild";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildSyntheticBinary } from "../build/synthetic-binary.ts";
import { buildInBrowser } from "../latest/browser-build.ts";
import { SYNTHETIC_BANNER, syntheticCliModules } from "./synthetic-cli.ts";

const REPOSITORY = path.resolve(import.meta.dirname, "..", "..");

describe("syntheticCliModules", () => {
  it("bundles with the real shims into a program that declares its version, with its banner as an asset and nothing missing", async () => {
    const built = await buildInBrowser({
      binary: buildSyntheticBinary({
        layout: "elf-appended",
        modules: syntheticCliModules("7.7.7"),
      }),
      esbuild: build,
      layout: {
        shimDir: path.join(REPOSITORY, "src", "shims"),
        entryPoint: path.join(REPOSITORY, "src", "entry", "browser-entry.ts"),
        packageDir: REPOSITORY,
      },
    });

    expect(built.version).toBe("7.7.7");
    expect(built.missing).toEqual([]);
    expect(built.assets).toEqual({ "/$bunfs/root/banner.txt": `${SYNTHETIC_BANNER}\n` });
    expect(built.bundle).toContain("/v1/messages");
  });
});
