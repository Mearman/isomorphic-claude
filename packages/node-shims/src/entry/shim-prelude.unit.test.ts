import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../shims/process-early.ts", () => ({ __processEarly: true }));
vi.mock("../shims/process-global.ts", () => ({}));
vi.mock("../shims/registry.ts", () => {
  globalThis.__NODE_MODULES = {} as NonNullable<typeof globalThis.__NODE_MODULES>;
  globalThis.__NODE_STUB = () => ({});

  return { __registry: true };
});
vi.mock("../bun/bun-shim.ts", () => ({}));

await import("./shim-prelude.ts");

afterEach(() => {
  vi.restoreAllMocks();
});

function dataModuleUrl(source: string): string {
  return `data:text/javascript;base64,${Buffer.from(source, "utf8").toString("base64")}`;
}

describe("shim-prelude deferred require coordination", () => {
  it("preloads queued deferred modules and transitive waves before __BUN_AFTER_IMPORT resolves", async () => {
    const afterImport = globalThis.__BUN_AFTER_IMPORT;
    const deferRequire = globalThis.__BUN_DEFER_REQUIRE;
    const requireDeferred = globalThis.__BUN_REQUIRE;
    const runtimeRequire = Reflect.get(globalThis, "require") as
      ((id: string) => unknown) | undefined;
    expect(afterImport).toBeTypeOf("function");
    expect(deferRequire).toBeTypeOf("function");
    expect(requireDeferred).toBeTypeOf("function");
    expect(runtimeRequire).toBeTypeOf("function");
    if (!afterImport || !deferRequire || !requireDeferred || !runtimeRequire) return;

    const leafId = "/$bunfs/root/test-leaf.js";
    const midId = "/$bunfs/root/test-mid.js";
    const leafUrl = dataModuleUrl("export const answer = 42;");
    const midUrl = dataModuleUrl(
      `export const readLeaf = () => globalThis.__BUN_REQUIRE(${JSON.stringify(leafId)}).answer;\n` +
        `globalThis.__BUN_DEFER_REQUIRE?.(${JSON.stringify(leafId)}, ${JSON.stringify(leafUrl)});\n`,
    );

    expect(() => requireDeferred(midId)).toThrow(/deferred embedded module not yet loaded/);

    const resolved = await afterImport(
      Promise.resolve("entry").then((value) => {
        deferRequire(midId, midUrl);

        return value;
      }),
    );
    expect(resolved).toBe("entry");
    const mid = requireDeferred(midId) as { readLeaf: () => number };
    expect(mid.readLeaf()).toBe(42);
    expect(runtimeRequire(leafId)).toMatchObject({ answer: 42 });
  });

  it("waits for in-flight deferred imports across concurrent __BUN_AFTER_IMPORT callers", async () => {
    const afterImport = globalThis.__BUN_AFTER_IMPORT;
    const deferRequire = globalThis.__BUN_DEFER_REQUIRE;
    const requireDeferred = globalThis.__BUN_REQUIRE;
    if (!afterImport || !deferRequire || !requireDeferred) {
      throw new Error("prelude globals missing");
    }

    const slowId = "/$bunfs/root/test-slow.js";
    const slowUrl = dataModuleUrl(
      "await new Promise((resolve) => setTimeout(resolve, 25));\nexport const ready = true;\n",
    );

    const first = afterImport(
      Promise.resolve("first").then((value) => {
        deferRequire(slowId, slowUrl);

        return value;
      }),
    );

    // Yield one microtask so `first` starts importing `slowUrl`, then start a second caller queueing the same id.
    await Promise.resolve();
    const second = afterImport(
      Promise.resolve("second").then((value) => {
        deferRequire(slowId, slowUrl);

        return value;
      }),
    );

    await expect(second).resolves.toBe("second");
    expect(requireDeferred(slowId)).toMatchObject({ ready: true });
    await expect(first).resolves.toBe("first");
  });

  it("records failed deferred loads without rejecting flush and rethrows when required", async () => {
    const afterImport = globalThis.__BUN_AFTER_IMPORT;
    const deferRequire = globalThis.__BUN_DEFER_REQUIRE;
    const requireDeferred = globalThis.__BUN_REQUIRE;
    if (!afterImport || !deferRequire || !requireDeferred) {
      throw new Error("prelude globals missing");
    }

    const brokenId = "/$bunfs/root/test-broken.js";
    const brokenUrl = dataModuleUrl('throw new Error("boom from deferred chunk");');

    await expect(
      afterImport(
        Promise.resolve("ok").then((value) => {
          deferRequire(brokenId, brokenUrl);

          return value;
        }),
      ),
    ).resolves.toBe("ok");

    expect(() => requireDeferred(brokenId)).toThrow("boom from deferred chunk");
  });
});
