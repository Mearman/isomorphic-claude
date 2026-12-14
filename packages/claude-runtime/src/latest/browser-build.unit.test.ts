import { build } from "esbuild";
import { afterAll, describe, expect, it } from "vitest";
import { buildSyntheticBinary } from "../build/synthetic-binary.ts";
import { createBuildFixture } from "../testing/latest-fixtures.ts";
import { buildInBrowser } from "./browser-build.ts";
import type { BuildStage } from "./browser-build.ts";
import { StageError } from "./errors.ts";

const fixture = createBuildFixture();

afterAll(() => {
  fixture.cleanup();
});

/** A synthetic executable of one program and optional extra modules. */
function binary(
  program: string,
  extra: readonly { name: string; contents: string }[] = [],
): Uint8Array {
  return buildSyntheticBinary({
    layout: "elf-appended",
    modules: [{ name: "/$bunfs/root/cli", contents: program }, ...extra],
  });
}

describe("buildInBrowser", () => {
  it("extracts and bundles, returning the declared version, the bundle and the text assets", async () => {
    const stages: BuildStage[] = [];
    const built = await buildInBrowser({
      binary: binary('const b = { VERSION:"4.5.6" }; globalThis.__built = b.VERSION;', [
        { name: "/$bunfs/root/note.txt", contents: "hello" },
      ]),
      esbuild: build,
      layout: fixture.layout,
      onStage: (stage) => {
        stages.push(stage);
      },
    });
    expect(built.version).toBe("4.5.6");
    expect(built.bundle).toContain("__built");
    expect(built.assets).toEqual({ "/$bunfs/root/note.txt": "hello" });
    expect(stages).toEqual(["extract", "bundle"]);
  });

  it("reports extract and bundle details through onDetail", async () => {
    const events: string[] = [];
    await buildInBrowser({
      binary: binary('const b = { VERSION:"4.5.6" }; globalThis.__built = b.VERSION;'),
      esbuild: build,
      layout: fixture.layout,
      onStage: (stage) => {
        events.push(`stage:${stage}`);
      },
      onDetail: (detail) => {
        events.push(`detail:${detail}`);
      },
    });

    expect(events[0]).toBe("stage:extract");
    expect(events[1]).toMatch(/^detail:parsing binary \(\d+\.\d MB\)$/u);
    expect(events[2]).toBe("detail:extracted 1 modules");
    expect(events[3]).toBe("stage:bundle");
    expect(events.some((e) => e.startsWith("detail:transforming modules (1/1 embedded,"))).toBe(
      true,
    );
    expect(events.at(-1)).toBe("detail:linking bundle");
  });

  it("falls back to the expected version when the entry declares none", async () => {
    const built = await buildInBrowser({
      binary: binary("globalThis.__x = 1;"),
      esbuild: build,
      layout: fixture.layout,
      expectedVersion: "7.8.9",
    });
    expect(built.version).toBe("7.8.9");
  });

  it("fails with an extract StageError when no version is declared or expected", async () => {
    const failure = await buildInBrowser({
      binary: binary("globalThis.__x = 1;"),
      esbuild: build,
      layout: fixture.layout,
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(StageError);
    expect(failure).toMatchObject({ stage: "extract" });
  });

  it("fails with an extract StageError on an unrecognised executable", async () => {
    const failure = await buildInBrowser({
      binary: new TextEncoder().encode("not an executable"),
      esbuild: build,
      layout: fixture.layout,
      expectedVersion: "1.0.0",
    }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ name: "StageError", stage: "extract" });
  });

  it("fails with a bundle StageError when the program imports a module it does not hold", async () => {
    const failure = await buildInBrowser({
      binary: binary('import "./absent.js"; const b = { VERSION:"1.0.0" };'),
      esbuild: build,
      layout: fixture.layout,
    }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ name: "StageError", stage: "bundle" });
  });

  it("fails with an extract StageError when the entry module has zero bytes even with expectedVersion", async () => {
    const failure = await buildInBrowser({
      binary: binary(""),
      esbuild: build,
      layout: fixture.layout,
      expectedVersion: "2.1.346",
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(StageError);
    expect(failure).toMatchObject({ name: "StageError", stage: "extract" });
    expect(failure instanceof Error ? failure.message : "").toContain(
      "zero bytes of embedded JavaScript",
    );
  });

  it("fails with a bundle StageError when esbuild itself fails", async () => {
    const failure = await buildInBrowser({
      binary: binary('const b = { VERSION:"1.0.0" };'),
      esbuild: async () => Promise.reject(new Error("wasm out of memory")),
      layout: fixture.layout,
    }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ stage: "bundle", message: "wasm out of memory" });
  });
});
