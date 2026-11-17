import { describe, expect, it } from "vitest";
import { recordModule } from "./recorder.ts";
import type { CallRecord } from "./recorder.ts";

/** A module with a plain function, one marked inert, a class and a nested shim. */
function sample() {
  class Thing {
    readonly value: number;

    constructor(value: number) {
      this.value = value;
    }

    static make(): string {
      return "made";
    }
  }
  const stub = (): string => "nothing";
  Reflect.set(stub, "inert", true);

  return { double: (n: number) => n * 2, stub, Thing, promises: { read: () => "read" }, flag: 7 };
}

describe("the call recorder", () => {
  it("records a call, passes the arguments and result through and leaves other members alone", () => {
    const records: CallRecord[] = [];
    const shim = recordModule("sample", sample(), (record) => {
      records.push(record);
    });

    expect(shim.double(4)).toBe(8);
    expect(shim.flag).toBe(7);
    expect(records).toEqual([{ module: "sample", member: "double", kind: "call" }]);
  });

  it("records a function marked inert as inert", () => {
    const records: CallRecord[] = [];
    const shim = recordModule("sample", sample(), (record) => {
      records.push(record);
    });
    shim.stub();

    expect(records).toEqual([{ module: "sample", member: "stub", kind: "inert" }]);
  });

  it("keeps a class constructible, with its statics and instances", () => {
    const records: CallRecord[] = [];
    const shim = recordModule("sample", sample(), (record) => {
      records.push(record);
    });
    const made = new shim.Thing(3);

    expect(made.value).toBe(3);
    expect(made).toBeInstanceOf(shim.Thing);
    expect(shim.Thing.make()).toBe("made");
    expect(records[0]).toEqual({ module: "sample", member: "Thing", kind: "call" });
  });

  it("records a call to a member the module lacks as missing and throws", () => {
    const records: CallRecord[] = [];
    const shim = recordModule("sample", sample(), (record) => {
      records.push(record);
    });
    const absent: unknown = Reflect.get(shim, "absent");
    if (typeof absent !== "function") throw new Error("a missing member must read as a function");

    expect(() => {
      Reflect.apply(absent, undefined, []);
    }).toThrow("sample.absent is not available");
    expect(records).toEqual([{ module: "sample", member: "absent", kind: "missing" }]);
  });

  it("lets the names the bundler's interop reads, and symbols, through", () => {
    const shim: Record<string | symbol, unknown> = recordModule(
      "sample",
      sample(),
      () => undefined,
    );

    expect(shim["default"]).toBeUndefined();
    expect(shim["__esModule"]).toBeUndefined();
    expect(shim["then"]).toBeUndefined();
    expect(shim[Symbol.iterator]).toBeUndefined();
  });

  it("records a nested module under its own name", () => {
    const records: CallRecord[] = [];
    const shim = recordModule(
      "sample",
      sample(),
      (record) => {
        records.push(record);
      },
      new Map([["promises", "sample/promises"]]),
    );

    expect(shim.promises.read()).toBe("read");
    expect(records).toEqual([{ module: "sample/promises", member: "read", kind: "call" }]);
  });
});
