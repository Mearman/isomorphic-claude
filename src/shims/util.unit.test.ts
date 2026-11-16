import nodeUtil from "node:util";
import { describe, expect, it } from "vitest";
import * as shim from "./util.ts";

describe("util", () => {
  it("formats like Node", () => {
    expect(shim.format("%s=%d %j", "a", 3, { x: 1 })).toBe(
      nodeUtil.format("%s=%d %j", "a", 3, { x: 1 }),
    );
    expect(shim.inspect({ a: [1, 2], b: "s" })).toBe(nodeUtil.inspect({ a: [1, 2], b: "s" }));
  });

  it("agrees with Node on deep strict equality", () => {
    class Point {
      x = 1;
    }
    const cases: [unknown, unknown][] = [
      [{ a: [1] }, { a: [1] }],
      [[1], [2]],
      [1, 1],
      [0, -0],
      [Number.NaN, Number.NaN],
      [new Date(5), new Date(5)],
      [new Date(5), new Date(6)],
      [/a/g, /a/g],
      [/a/g, /a/i],
      [new Map([[1, { a: 1 }]]), new Map([[1, { a: 1 }]])],
      [new Map([[1, 1]]), new Map([[1, 2]])],
      [new Set([1, 2]), new Set([2, 1])],
      [new Set([1]), new Set([2])],
      [new Point(), { x: 1 }],
      [{ a: 1, b: undefined }, { a: 1 }],
      [{ [Symbol.for("s")]: 1 }, { [Symbol.for("s")]: 1 }],
      [null, {}],
      [[], {}],
    ];
    for (const [a, b] of cases) {
      expect(shim.isDeepStrictEqual(a, b), `${String(a)} vs ${String(b)}`).toBe(
        nodeUtil.isDeepStrictEqual(a, b),
      );
    }
  });

  it("names system errors and strips terminal control sequences like Node", () => {
    for (const code of [-1, -2, -13, -17]) {
      expect(shim.getSystemErrorName(code)).toBe(nodeUtil.getSystemErrorName(code));
    }
    expect(shim.getSystemErrorName(-999_999)).toBe("UNKNOWN");
    const colored = "\u001B[31mred\u001B[0m and \u001B[1;4mbold\u001B[m";
    expect(shim.stripVTControlCharacters(colored)).toBe(nodeUtil.stripVTControlCharacters(colored));
  });

  it("promisifies a callback function and rejects with its error", async () => {
    const double = shim.promisify(
      (value: number, callback: (error: null, result: number) => void) => {
        callback(null, value * 2);
      },
    );
    expect(await double(4)).toBe(8);
    const failing = shim.promisify((callback: (error: Error) => void) => {
      callback(new Error("bad"));
    });
    await expect(failing()).rejects.toThrow("bad");
  });

  it("supports inherits, deprecate and debuglog", () => {
    function A(): void {
      /* constructor under test */
    }
    function B(): void {
      /* constructor under test */
    }
    shim.inherits(B, A);
    expect(Reflect.construct(B, []) instanceof A).toBe(true);
    expect(shim.deprecate(() => 1, "x")()).toBe(1);
    expect(typeof shim.debuglog("t")).toBe("function");
  });

  it("answers the type checks the polyfill refuses", () => {
    expect(shim.types.isDate(new Date())).toBe(true);
    expect(shim.types.isProxy(new Proxy({}, {}))).toBe(false);
    expect(shim.types.isExternal({})).toBe(false);
    expect(shim.types.isNativeError(new TypeError("x"))).toBe(true);
    expect(shim.types.isNativeError({})).toBe(false);
    expect(shim.types.isPromise(Promise.resolve())).toBe(true);
    expect(shim.types.isModuleNamespaceObject({})).toBe(false);
  });

  it("replaces toUSVString, styleText and parseArgs", () => {
    expect(shim.toUSVString("a\uD800b")).toBe(nodeUtil.toUSVString("a\uD800b"));
    expect(shim.styleText("red", "text")).toBe("text");
    expect(() => shim.parseArgs()).toThrow("not available in the browser shim");
    expect(shim.default.TextEncoder).toBe(TextEncoder);
    expect(shim.isArray([])).toBe(true);
  });
});
