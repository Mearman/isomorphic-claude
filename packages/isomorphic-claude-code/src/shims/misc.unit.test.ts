import nodeAsyncHooks from "node:async_hooks";
import nodeVm from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import * as shim from "./misc.ts";

/** What both AsyncLocalStorage implementations offer to the script. */
interface Storage {
  run: <R>(store: string, fn: () => R) => R;
  exit: <R>(fn: () => R) => R;
  getStore: () => string | undefined;
}

afterEach(() => {
  Reflect.deleteProperty(globalThis, "__NODE_MODULES");
});

describe("AsyncLocalStorage", () => {
  it("scopes the store to a synchronous call as Node does", () => {
    const script = (storage: Readonly<Storage>): unknown[] => {
      const log: unknown[] = [storage.getStore()];
      log.push(
        storage.run("a", () => [storage.getStore(), storage.run("b", () => storage.getStore())]),
      );
      log.push(storage.getStore());
      log.push(storage.run("c", () => storage.exit(() => storage.getStore())));

      return log;
    };
    expect(script(new shim.AsyncLocalStorage<string>())).toEqual(
      script(new nodeAsyncHooks.AsyncLocalStorage<string>()),
    );
  });

  it("restores the previous store when the callback throws and passes arguments through", () => {
    const storage = new shim.AsyncLocalStorage<number>();
    expect(() =>
      storage.run(1, () => {
        throw new Error("x");
      }),
    ).toThrow("x");
    expect(storage.getStore()).toBeUndefined();
    expect(storage.run(2, (a: number, b: number) => a + b, 3, 4)).toBe(7);
    storage.enterWith(9);
    expect(storage.getStore()).toBe(9);
    storage.disable();
    expect(storage.getStore()).toBeUndefined();
  });
});

describe("async_hooks", () => {
  it("runs an AsyncResource's function directly with its this", () => {
    const resource = new shim.async_hooks.AsyncResource();
    const target = { n: 5 };
    expect(
      resource.runInAsyncScope(function (this: Readonly<{ n: number }>) {
        return this.n;
      }, target),
    ).toBe(5);
    expect(shim.async_hooks.executionAsyncId()).toBe(0);
    const hook = shim.async_hooks.createHook();
    hook.enable();
    hook.disable();
  });
});

describe("vm", () => {
  it("evaluates an expression with the context's variables, as Node does", () => {
    expect(shim.vm.runInNewContext("a + b", { a: 1, b: 2 })).toBe(
      nodeVm.runInNewContext("a + b", { a: 1, b: 2 }),
    );
    expect(shim.vm.runInNewContext("1 + 1")).toBe(2);
  });

  it("runs code in this context and through a Script", () => {
    expect(shim.vm.runInThisContext("6 * 7")).toBe(42);
    expect(new shim.vm.Script("1 + 2").runInThisContext()).toBe(3);
    const context = { x: 1 };
    expect(shim.vm.createContext(context)).toBe(context);
    expect(shim.vm.createContext()).toEqual({});
    expect(shim.vm.isContext()).toBe(true);
  });
});

describe("module", () => {
  it("resolves only what the page registered, ignoring a node: prefix", () => {
    const events = { name: "events" };
    Reflect.set(globalThis, "__NODE_MODULES", { events });
    const require = shim.module_.createRequire();
    expect(require("events")).toBe(events);
    expect(require("node:events")).toBe(events);
    expect(() => require("nothing")).toThrow(
      "require(nothing) is not available in the browser shim",
    );
    expect(shim.module_.isBuiltin("node:events")).toBe(true);
    expect(shim.module_.isBuiltin("nothing")).toBe(false);
  });

  it("has no builtins before the page registers any", () => {
    expect(shim.module_.isBuiltin("fs")).toBe(false);
    expect(() => shim.module_.createRequire()("fs")).toThrow();
    expect(shim.module_.builtinModules).toEqual([]);
  });
});

describe("worker_threads and perf_hooks", () => {
  it("reports the main thread and refuses to start a worker", () => {
    expect(shim.worker_threads).toMatchObject({
      isMainThread: true,
      parentPort: null,
      workerData: null,
      threadId: 0,
    });
    expect(() => new shim.worker_threads.Worker()).toThrow("not available in the browser shim");
  });

  it("exposes performance and an empty event loop histogram", () => {
    expect(shim.perf_hooks.performance).toBe(performance);
    const histogram = shim.perf_hooks.monitorEventLoopDelay();
    expect(histogram.percentile()).toBe(0);
    expect(histogram.mean).toBe(0);
  });
});

describe("timers and readline", () => {
  it("runs setImmediate as a zero-delay timer", async () => {
    const ran = await new Promise<string>((resolve) => {
      shim.timers.setImmediate(resolve, "done");
    });
    expect(ran).toBe("done");
  });

  it("makes an interface that is an emitter, ends immediately when iterated and ignores prompts", async () => {
    const lines = shim.readline.createInterface();
    lines.on("line", () => undefined);
    expect(lines.listenerCount("line")).toBe(1);
    lines.question();
    lines.close();
    const seen: unknown[] = [];
    for await (const line of lines) seen.push(line);
    expect(seen).toEqual([]);
    shim.readline.emitKeypressEvents();
  });
});
