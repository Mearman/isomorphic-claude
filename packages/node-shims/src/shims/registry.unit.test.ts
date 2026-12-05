import { describe, expect, it } from "vitest";
import * as childProcess from "./child_process.ts";
import * as fs from "./fs.ts";
import * as stream from "./stream.ts";
import { registry as netRegistry } from "./netstubs.ts";
import type { NodeModuleName } from "./registry.ts";
import "./registry.ts";

/** Every module name the bundle may require at run time, as the table must serve them. A name added to `NodeModules` and not listed here fails the exhaustiveness check below. */
const NAMES = {
  fs: true,
  "fs/promises": true,
  path: true,
  "path/posix": true,
  "path/win32": true,
  events: true,
  util: true,
  stream: true,
  string_decoder: true,
  buffer: true,
  assert: true,
  os: true,
  tty: true,
  crypto: true,
  child_process: true,
  perf_hooks: true,
  timers: true,
  worker_threads: true,
  async_hooks: true,
  vm: true,
  module: true,
  readline: true,
  "readline/promises": true,
  "stream/promises": true,
  "timers/promises": true,
  "stream/web": true,
  "stream/consumers": true,
  "util/types": true,
  url: true,
  process: true,
  "bun:jsc": true,
} satisfies Record<NodeModuleName, true>;

describe("the registry of built-in modules", () => {
  it("resolves every name the bundle may require", () => {
    const modules = new Map(Object.entries(globalThis.__NODE_MODULES ?? {}));
    for (const name of Object.keys(NAMES)) {
      expect(modules.get(name), name).toBeDefined();
      expect(modules.get(name), name).not.toBeNull();
    }
    expect([...modules.keys()].sort()).toEqual(Object.keys(NAMES).sort());
  });

  it("serves the functions of the shims under the names of the built-ins", () => {
    const modules = globalThis.__NODE_MODULES;
    expect(modules?.fs.readFileSync).toBe(fs.readFileSync);
    expect(modules?.fs.promises).toBe(fs.promises);
    expect(modules?.["fs/promises"]).toBe(fs.promises);
    expect(modules?.child_process.spawn).toBe(childProcess.spawn);
    expect(modules?.path).toBe(modules?.["path/posix"]);
    expect(modules?.path.join("/a", "b")).toBe("/a/b");
    expect(modules?.crypto.createHash("sha1").update("a").digest("hex")).toHaveLength(40);
    expect(modules?.events).toBeTypeOf("function");
  });

  it("serves the Windows path functions beside the POSIX ones, which the program calls on every platform", () => {
    const modules = globalThis.__NODE_MODULES;
    expect(modules?.path.win32).toBe(modules?.["path/win32"]);
    expect(modules?.path.win32.isAbsolute("C:\\tools\\sign-in.cmd")).toBe(true);
    expect(modules?.path.win32.isAbsolute("scripts/sign-in.sh")).toBe(false);
    expect(modules?.path.isAbsolute("C:\\tools\\sign-in.cmd")).toBe(false);
  });

  it("gives each module the members of its default export as well as its namespace", () => {
    const modules = globalThis.__NODE_MODULES;
    expect(Object.keys(modules?.fs ?? {})).toEqual(
      expect.arrayContaining(["readFileSync", "promises", "default"]),
    );
    expect(modules?.os.homedir).toBeTypeOf("function");
    expect(modules?.url.fileURLToPath).toBeTypeOf("function");
    expect(Reflect.get(modules?.stream ?? {}, "Readable")).toBeTypeOf("function");
    expect(modules?.fs).not.toBe(fs);
  });

  it("serves the process object itself as the process module, with its environment", () => {
    const modules = globalThis.__NODE_MODULES;
    expect(modules?.process).toBe(globalThis.process);
    expect(modules?.process.env).toBeTypeOf("object");
  });

  it("serves the stream module as the Stream constructor with the other streams as members, as Node does", () => {
    const modules = globalThis.__NODE_MODULES;
    expect(modules?.stream).toBeTypeOf("function");
    expect(modules?.stream.prototype).toBeTypeOf("object");
    expect(Reflect.get(modules?.stream ?? {}, "Readable")).toBe(stream.nodeStreams.Readable);
    expect(Reflect.get(modules?.stream ?? {}, "Stream")).toBe(modules?.stream);
    expect(new stream.nodeStreams.Readable()).toBeInstanceOf(stream.Readable);

    // A CommonJS module that inherits from the module it requires, as the JSON web signature library does.
    class Inheriting {
      value = 1;
    }
    expect(() => {
      Object.setPrototypeOf(Inheriting.prototype, modules?.stream.prototype ?? null);
    }).not.toThrow();
  });

  it("serves the bun:jsc hooks as safe browser no-ops", () => {
    const jsc = globalThis.__NODE_MODULES?.["bun:jsc"];
    expect(jsc?.noInline).toBeTypeOf("function");
    expect(jsc?.fullGC).toBeTypeOf("function");
    expect(jsc?.drainMicrotasks).toBeTypeOf("function");
    expect(jsc?.bytecodeOrderStats).toBeTypeOf("function");
    expect(jsc?.heapStats()).toEqual({ objectTypeCounts: {} });
    expect(jsc?.estimateShallowMemoryUsageOf()).toBe(0);
    const stats = jsc?.bytecodeOrderStats();
    expect(stats).toBeUndefined();
    jsc?.noInline();
    jsc?.fullGC();
    jsc?.drainMicrotasks();
  });

  it("serves the network stubs by name through __NODE_STUB", () => {
    const stub = globalThis.__NODE_STUB;
    for (const [name, served] of Object.entries(netRegistry)) {
      expect(stub?.(name), name).toBe(served);
    }
  });

  it("answers any other name with a module whose functions throw, naming the member", () => {
    const missing = globalThis.__NODE_STUB?.("cluster");
    expect(missing).toBeDefined();
    expect(Reflect.get(missing ?? {}, "__esModule")).toBe(false);
    expect(Reflect.get(missing ?? {}, "then")).toBeUndefined();
    const member: unknown = Reflect.get(missing ?? {}, "fork");
    if (typeof member !== "function")
      throw new Error("a member of a throwing module is a function");
    expect(() => {
      Reflect.apply(member, undefined, []);
    }).toThrow("cluster.fork is not available in the browser shim");
  });
});
