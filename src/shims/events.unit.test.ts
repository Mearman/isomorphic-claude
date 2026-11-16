import { EventEmitter as NodeEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { EventEmitter } from "./events.ts";

type Emitter = EventEmitter | NodeEmitter;

/** Runs the same script on an emitter and records what the listeners saw, so the shim can be compared with Node's. */
function script(emitter: Emitter): unknown[] {
  const log: unknown[] = [];
  emitter.on("a", (...args: readonly unknown[]) => log.push(["on", ...args]));
  emitter.prependListener("a", () => log.push("first"));
  emitter.once("a", () => log.push("once"));
  emitter.prependOnceListener("a", () => log.push("prepended once"));
  log.push(emitter.emit("a", 1, 2), emitter.emit("a", 3), emitter.emit("none"));
  log.push(emitter.listenerCount("a"), emitter.eventNames());
  const handler = (): void => undefined;
  emitter.on("b", handler);
  emitter.once("b", handler);
  emitter.off("b", handler);
  log.push(emitter.listenerCount("b"));
  emitter.removeAllListeners("a");
  log.push(emitter.listenerCount("a"));
  emitter.on("newListener", (type: unknown) => log.push(["new", type]));
  emitter.on("c", () => undefined);

  return log;
}

describe("EventEmitter", () => {
  it("calls listeners, once-listeners and prepended listeners as Node does", () => {
    expect(script(new EventEmitter())).toEqual(script(new NodeEmitter()));
  });

  it("throws an error event that nothing listens to, as Node does", () => {
    const failure = new Error("boom");
    expect(() => new EventEmitter().emit("error", failure)).toThrow(failure);
    expect(() => new EventEmitter().emit("error", "text")).toThrow("Unhandled error. (text)");
  });

  it("returns the original function from listeners() for a once registration", () => {
    const emitter = new EventEmitter();
    const handler = (): void => undefined;
    emitter.once("x", handler);
    expect(emitter.listeners("x")).toEqual([handler]);
    expect(emitter.rawListeners("x")[0]).not.toBe(handler);
  });

  it("refuses a listener that is not a function", () => {
    expect(() => new EventEmitter().on("x", "no" as unknown as () => void)).toThrow(TypeError);
  });

  it("resolves events.once with the arguments and rejects it on an error event", async () => {
    const emitter = new EventEmitter();
    const arrived = EventEmitter.once(emitter, "go");
    emitter.emit("go", 1, "two");
    expect(await arrived).toEqual([1, "two"]);
    const failing = EventEmitter.once(emitter, "go");
    emitter.emit("error", new Error("nope"));
    await expect(failing).rejects.toThrow("nope");
    expect(emitter.listenerCount("go")).toBe(0);
    expect(emitter.listenerCount("error")).toBe(0);
  });

  it("rejects events.once with an AbortError when the signal aborts", async () => {
    const emitter = new EventEmitter();
    const controller = new AbortController();
    const waiting = EventEmitter.once(emitter, "go", { signal: controller.signal });
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ name: "AbortError", code: "ABORT_ERR" });
    expect(emitter.listenerCount("go")).toBe(0);
  });

  it("iterates events.on and ends with an AbortError when the signal aborts", async () => {
    const emitter = new EventEmitter();
    const controller = new AbortController();
    const iterator = EventEmitter.on(emitter, "tick", { signal: controller.signal });
    emitter.emit("tick", 1);
    emitter.emit("tick", 2);
    expect((await iterator.next()).value).toEqual([1]);
    expect((await iterator.next()).value).toEqual([2]);
    controller.abort();
    await expect(iterator.next()).rejects.toMatchObject({ name: "AbortError" });
    expect(emitter.listenerCount("tick")).toBe(0);
  });
});
