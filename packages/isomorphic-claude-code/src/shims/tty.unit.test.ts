import type * as TtyModule from "./tty.ts";
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

/** Loads the tty shim as a page with the given `__PROCESS_INIT` would. */
async function load(init: object | undefined): Promise<typeof TtyModule> {
  vi.resetModules();
  vi.stubGlobal("__PROCESS_INIT", init);

  return import("./tty.ts");
}

describe("tty.isatty", () => {
  it("is false for every descriptor outside a terminal session", async () => {
    const tty = await load({ argv: [] });
    expect([0, 1, 2, 3, 99].map((fd) => tty.isatty(fd))).toEqual([
      false,
      false,
      false,
      false,
      false,
    ]);
    expect((await load(undefined)).isatty(1)).toBe(false);
  });

  it("is true for the three standard descriptors in a terminal session", async () => {
    const tty = await load({ tty: { cols: 80, rows: 24 } });
    expect([0, 1, 2, 3, 99].map((fd) => tty.isatty(fd))).toEqual([true, true, true, false, false]);
    expect(tty.default.isatty).toBe(tty.isatty);
  });

  it("provides the stream classes code checks for", async () => {
    const tty = await load(undefined);
    expect(typeof tty.ReadStream).toBe("function");
    expect(typeof tty.WriteStream).toBe("function");
  });
});
