import nodeVm from "node:vm";
import { beforeAll, describe, expect, it } from "vitest";
import { installVmInterpreter } from "../interpreter/install.ts";
import { vm } from "./vm.ts";

beforeAll(installVmInterpreter);

/** Runs `code` in a fresh context made from `context` by both implementations, returning each result. */
function both(code: string, context: () => object = () => ({})): [unknown, unknown] {
  return [
    vm.runInContext(code, vm.createContext(context())),
    nodeVm.runInContext(code, nodeVm.createContext(context())),
  ];
}

/** Lets the microtasks that run the guest's promise jobs go first. */
async function settled(): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

describe("vm contexts", () => {
  it("resolves the code's free variables to the sandbox's properties, as Node does", () => {
    const [shim, node] = both("a + b", () => ({ a: 1, b: 2 }));
    expect(shim).toBe(3);
    expect(shim).toBe(node);
  });

  it("hides this realm's globals and keeps the standard ones, as Node does", () => {
    const code =
      "[typeof process, typeof setTimeout, typeof fetch, typeof Array, typeof JSON, typeof Promise].join()";
    const [shim, node] = both(code);
    expect(shim).toBe("undefined,undefined,undefined,function,object,function");
    expect(shim).toBe(node);
  });

  it("writes undeclared assignments, globalThis properties and top-level declarations to the sandbox", () => {
    const code = "made = seed + 1; globalThis.viaGlobal = 3; this.viaThis = 4; var declared = 5;";
    const context = vm.createContext({ seed: 1 });
    vm.runInContext(code, context);
    const nodeContext = nodeVm.createContext({ seed: 1 });
    nodeVm.runInContext(code, nodeContext);
    expect({ ...context }).toEqual({ seed: 1, made: 2, viaGlobal: 3, viaThis: 4, declared: 5 });
    expect({ ...context }).toEqual({ ...nodeContext });
  });

  it("reads a sandbox property set after the context was made", () => {
    const context = vm.createContext({});
    Reflect.set(context, "later", 7);
    expect(vm.runInContext("later * 2", context)).toBe(14);
  });

  it("keeps the guest's built-ins its own, as Node does: changing them changes nothing here", () => {
    const now = Date.now;
    const code =
      "Date.now = () => { throw new Error('no clock') }; Object.prototype.polluted = 1; Object.freeze(Array.prototype); typeof Date.now";
    const [shim, node] = both(code);
    expect(shim).toBe("function");
    expect(shim).toBe(node);
    expect(Date.now).toBe(now);
    expect(Reflect.get({}, "polluted")).toBeUndefined();
    expect(Object.isFrozen(Array.prototype)).toBe(false);
  });

  it("compiles code a function's constructor makes inside the context", () => {
    const [shim, node] = both(
      '[(() => {}).constructor("return typeof process")(), Function("return this")() === globalThis].join()',
    );
    expect(shim).toBe("undefined,true");
    expect(shim).toBe(node);
  });

  it("makes the code's globalThis and top-level this one object, and a context of it", () => {
    const context = vm.createContext({});
    const global = vm.runInContext("this", context);
    expect(vm.runInContext("this === globalThis", context)).toBe(true);
    expect(vm.isContext(global)).toBe(true);
    expect(vm.runInContext("this", context)).toBe(global);
  });

  it("passes host objects by reference, so a guest's change is seen here and identity holds", () => {
    const shared = { list: [1, 2] };
    const context = vm.createContext({ shared });
    vm.runInContext("shared.list.push(3); shared.added = 'yes'", context);
    expect(shared).toEqual({ list: [1, 2, 3], added: "yes" });
    expect(vm.runInContext("shared", context)).toBe(shared);
    expect(vm.runInContext("Array.isArray(shared.list)", context)).toBe(true);
  });

  it("passes guest objects by reference, so the host reads and calls them", () => {
    const context = vm.createContext({});
    const made: unknown = vm.runInContext(
      "({ n: 2, twice(x) { return x * this.n }, items: [1, 2, 3] })",
      context,
    );
    if (typeof made !== "object" || made === null) throw new Error("no object came back");
    expect(Reflect.get(made, "n")).toBe(2);
    const twice: unknown = Reflect.get(made, "twice");
    if (typeof twice !== "function") throw new Error("no function came back");
    expect(Reflect.apply(twice, made, [5])).toBe(10);
    const items: unknown = Reflect.get(made, "items");
    expect(Array.isArray(items)).toBe(true);
    expect(JSON.stringify(items)).toBe("[1,2,3]");
    expect(Object.keys(made)).toEqual(["n", "twice", "items"]);
    expect(JSON.stringify(made)).toBe('{"n":2,"items":[1,2,3]}');
  });

  it("calls host functions with guest values and gives the guest what they return", () => {
    const seen: unknown[] = [];
    const context = vm.createContext({
      record: (value: unknown): string => {
        seen.push(value);

        return "recorded";
      },
    });
    expect(vm.runInContext("record({ a: [1] }) + '!'", context)).toBe("recorded!");
    expect(JSON.stringify(seen)).toBe('[{"a":[1]}]');
  });

  it("carries errors both ways and lets each side read them", () => {
    const context = vm.createContext({
      fail: (): never => {
        throw new RangeError("from the host");
      },
    });
    expect(vm.runInContext("try { fail() } catch (e) { e.message }", context)).toBe(
      "from the host",
    );
    expect(() => vm.runInContext("throw new TypeError('from the guest')", context)).toThrow(
      "from the guest",
    );
    let caught: unknown;
    try {
      vm.runInContext("null.x", context);
    } catch (error) {
      caught = error;
    }
    expect(String(Reflect.get(Object(caught), "name"))).toBe("TypeError");
  });

  it("settles a guest promise awaited by the host and a host promise awaited by the guest", async () => {
    const context = vm.createContext({ later: async (): Promise<number> => Promise.resolve(41) });
    const result: unknown = vm.runInContext("(async () => (await later()) + 1)()", context);
    await expect(Promise.resolve(result)).resolves.toBe(42);
  });

  it("runs a guest callback a host timer calls, and the promise jobs it queues", async () => {
    const context = vm.createContext({ setTimeout, results: [] });
    vm.runInContext(
      "setTimeout(() => { Promise.resolve(5).then((n) => results.push(n)) }, 0)",
      context,
    );
    await settled();
    await settled();
    expect(Reflect.get(context, "results")).toEqual([5]);
  });

  it("keeps symbols, including well-known ones, the same across the membrane", () => {
    const tag = Symbol("tag");
    const context = vm.createContext({ tag, list: [1, 2] });
    expect(vm.runInContext("tag", context)).toBe(tag);
    expect(vm.runInContext("[...list].length", context)).toBe(2);
    const made: unknown = vm.runInContext(
      "({ [Symbol.iterator]: function* () { yield 9 } })",
      context,
    );
    const iterate: unknown =
      typeof made === "object" && made !== null ? Reflect.get(made, Symbol.iterator) : undefined;
    expect(typeof iterate).toBe("function");
  });

  it("interrupts code that runs past its timeout, as Node does", () => {
    const context = vm.createContext({});
    expect(() => vm.runInContext("for (;;) {}", context, { timeout: 50 })).toThrow(
      "Script execution timed out after 50ms",
    );
    expect(vm.runInContext("1 + 1", context)).toBe(2);
  });

  it("runs a Script in a context and in a new one, and code in this realm", () => {
    const script = new vm.Script("n * 2");
    expect(script.runInContext(vm.createContext({ n: 4 }))).toBe(8);
    expect(script.runInNewContext({ n: 5 })).toBe(10);
    expect(new vm.Script("6 * 7").runInThisContext()).toBe(42);
    expect(vm.runInThisContext("typeof process")).toBe("object");
  });

  it("evaluates runInNewContext in a context of its own", () => {
    const context = { a: 1 };
    expect(vm.runInNewContext("b = a + 1", context)).toBe(2);
    expect({ ...context }).toEqual({ a: 1, b: 2 });
    expect(vm.isContext(context)).toBe(true);
  });

  it("knows which objects are contexts and refuses to run in one that is not", () => {
    const plain = {};
    expect(vm.isContext(plain)).toBe(false);
    expect(() => vm.runInContext("1", plain)).toThrow(TypeError);
    expect(vm.createContext(plain)).toBe(plain);
    expect(vm.isContext(plain)).toBe(true);
    expect(vm.createContext(plain)).toBe(plain);
  });

  it("keeps crossing values after the guest's code removes the built-ins the membrane uses", () => {
    // The CLI's workflow prelude removes WeakRef from its context before any host object crosses.
    const context = vm.createContext({ given: { a: 1 } });
    vm.runInContext(
      "delete globalThis.WeakRef; delete globalThis.Proxy; delete globalThis.Reflect; globalThis.Symbol = undefined; globalThis.String = undefined; globalThis.TypeError = undefined",
      context,
    );
    expect(vm.runInContext("given.a", context)).toBe(1);
    const made: unknown = vm.runInContext("({ b: [2] })", context);
    expect(JSON.stringify(made)).toBe('{"b":[2]}');
  });

  it("lets a guest freeze a host object it was given, consistently on both sides", () => {
    const given = { a: 1 };
    const context = vm.createContext({ given });
    expect(vm.runInContext("Object.freeze(given); Object.isFrozen(given)", context)).toBe(true);
    expect(Object.isFrozen(given)).toBe(true);
    expect(vm.runInContext("given.a", context)).toBe(1);
  });

  it("lets WeakMap instances from one context be read and written via WeakMap.prototype in another, as Node does", () => {
    const holder = vm.createContext({ __proto__: null });
    const shared = vm.runInContext("new WeakMap()", holder);
    const first = vm.createContext({});
    const second = vm.createContext({});
    const write: unknown = vm.runInContext(
      "(wm) => { const key = {}; WeakMap.prototype.set.call(wm, key, 42); return WeakMap.prototype.get.call(wm, key); }",
      first,
    );
    if (typeof write !== "function") throw new Error("expected function from first context");
    expect(Reflect.apply(write, undefined, [shared])).toBe(42);
    const check: unknown = vm.runInContext(
      "(wm) => { const key = {}; WeakMap.prototype.set.call(wm, key, 7); return WeakMap.prototype.get.call(wm, key); }",
      second,
    );
    if (typeof check !== "function") throw new Error("expected function from second context");
    expect(Reflect.apply(check, undefined, [shared])).toBe(7);
  });

  it("creates an isolated global without contextifying a sandbox object when given DONT_CONTEXTIFY, as Node does", () => {
    const context = vm.createContext(vm.constants.DONT_CONTEXTIFY);
    expect(vm.isContext(context)).toBe(true);
    expect(vm.runInContext("this", context)).toBe(context);
    Object.defineProperty(context, "injected", {
      value: 9,
      writable: true,
      enumerable: true,
      configurable: true,
    });
    expect(vm.runInContext("injected * 2", context)).toBe(18);
    const second = vm.createContext(vm.constants.DONT_CONTEXTIFY);
    expect(second).not.toBe(context);
    expect(vm.runInContext("typeof injected", second)).toBe("undefined");
  });
});
