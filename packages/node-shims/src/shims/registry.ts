/**
 * Registers the shimmed built-ins so the bundle's runtime `require("fs")` (and every other built-in it requires) resolves to them. Importing this module installs `globalThis.__NODE_MODULES`, the table of modules by name, and `globalThis.__NODE_STUB`, which serves the network and system built-ins that have no browser equivalent and answers any other name with a module whose every function throws.
 */
import assert from "assert";
import * as buffer from "./buffer.ts";
import { bunJsc } from "./bun-jsc.ts";
import * as childProcess from "./child_process.ts";
import * as crypto from "./crypto.ts";
import events from "./events.ts";
import * as fs from "./fs.ts";
import * as misc from "./misc.ts";
import { registry as netRegistry } from "./netstubs.ts";
import * as os from "./os.ts";
import path, { win32 } from "./path.ts";
import * as promises from "./promises.ts";
import { readline, readlinePromises } from "./readline.ts";
import * as stream from "./stream.ts";
import { StringDecoder } from "string_decoder";
import * as tty from "./tty.ts";
import * as url from "./url.ts";
import { recordModule } from "./recorder.ts";
import util from "./util.ts";
import { vm } from "./vm.ts";

/** A module namespace together with the members of its default export, which win: what `require` returns for a module the bundle reads both ways (`require("fs").readFileSync` and `require("fs").default.readFileSync`). */
export type Merged<Namespace, Default> = Omit<Namespace, keyof Default> & Default;

/**
 * The built-in modules the bundle may require, by name, each typed as the shim module it is built from: an entry that names the wrong module, or a shim whose surface changed shape, fails to compile here. The one place the list of names exists.
 */
export interface NodeModules {
  fs: Merged<typeof fs, typeof fs.default>;
  "fs/promises": typeof fs.promises;
  path: typeof path;
  "path/posix": typeof path;
  "path/win32": typeof win32;
  events: typeof events;
  util: typeof util;
  stream: typeof stream.Stream;
  string_decoder: { StringDecoder: typeof StringDecoder };
  buffer: typeof buffer;
  assert: typeof assert;
  os: Merged<typeof os, typeof os.default>;
  tty: Merged<typeof tty, typeof tty.default>;
  crypto: Merged<typeof crypto, typeof crypto.default>;
  child_process: Merged<typeof childProcess, typeof childProcess.default>;
  perf_hooks: typeof misc.perf_hooks;
  timers: typeof misc.timers;
  worker_threads: typeof misc.worker_threads;
  async_hooks: typeof misc.async_hooks;
  vm: typeof vm;
  module: typeof misc.module_;
  readline: typeof readline;
  "readline/promises": typeof readlinePromises;
  "stream/promises": typeof promises.streamPromises;
  "timers/promises": typeof promises.timersPromises;
  "stream/web": typeof promises.streamWeb;
  "stream/consumers": typeof promises.streamConsumers;
  "util/types": typeof promises.utilTypes;
  url: Merged<typeof url, typeof url.default>;
  process: typeof globalThis.process;
  "bun:jsc": typeof bunJsc;
}

/** The name of a built-in module that has a shim. */
export type NodeModuleName = keyof NodeModules;

declare global {
  /** The shimmed built-ins by module name; the bundle's `require` reads it. */
  var __NODE_MODULES: NodeModules | undefined;
  /** The module the bundle gets for a network or system built-in: one of the stubs of `netstubs.ts`, or a module whose functions throw. */
  var __NODE_STUB: ((name: string) => object) | undefined;
}

/** A module of any shape whose every member is a function that throws, naming the member, when called. `__esModule` is false and `then` is undefined, so the module is neither mistaken for an ES module nor awaited as a promise. */
function throwingModule(name: string): object {
  return new Proxy(
    {},
    {
      get: (_target, key) => {
        if (key === "__esModule") return false;
        if (key === "then") return undefined;

        return () => {
          throw new Error(`${name}.${String(key)} is not available in the browser shim`);
        };
      },
    },
  );
}

const stubs = new Map(Object.entries(netRegistry));

globalThis.__NODE_STUB = (name) => stubs.get(name) ?? throwingModule(name);

const modules: NodeModules = {
  fs: { ...fs, ...fs.default },
  "fs/promises": fs.promises,
  path,
  "path/posix": path,
  "path/win32": win32,
  events,
  util,
  // Node's stream module is the Stream constructor itself with the other streams as members: a CommonJS module that inherits from what it requires (the JSON web signature library does) needs a constructor with a prototype, and its classes are the callable ones, as old-style subclasses call them on themselves (`Writable.call(this)`).
  stream: Object.defineProperties(stream.nodeStreams.Stream, {
    ...Object.getOwnPropertyDescriptors(stream),
    ...Object.getOwnPropertyDescriptors(stream.nodeStreams),
  }),
  string_decoder: { StringDecoder },
  buffer,
  assert,
  os: { ...os, ...os.default },
  tty: { ...tty, ...tty.default },
  crypto: { ...crypto, ...crypto.default },
  child_process: { ...childProcess, ...childProcess.default },
  perf_hooks: misc.perf_hooks,
  timers: misc.timers,
  worker_threads: misc.worker_threads,
  async_hooks: misc.async_hooks,
  vm,
  module: misc.module_,
  readline,
  "readline/promises": readlinePromises,
  "stream/promises": promises.streamPromises,
  "timers/promises": promises.timersPromises,
  "stream/web": promises.streamWeb,
  "stream/consumers": promises.streamConsumers,
  "util/types": promises.utilTypes,
  url: { ...url, ...url.default },
  process: globalThis.process,
  "bun:jsc": bunJsc,
};

const recorder = globalThis.__SHIM_RECORDER;
if (recorder !== undefined) {
  globalThis.__SHIM_RECORD_MODULE = recordModule;
  modules.fs = recordModule("fs", modules.fs, recorder, new Map([["promises", "fs/promises"]]));
  modules["fs/promises"] = recordModule("fs/promises", modules["fs/promises"], recorder);
  modules.child_process = recordModule("child_process", modules.child_process, recorder);
  modules.os = recordModule("os", modules.os, recorder);
  globalThis.process = recordModule("process", globalThis.process, recorder);
}

// The process module is the global process itself (installed before this registry), and after the recorder wraps it, the wrapped one, so a module that requires "process" reads the same environment as the bundle.
modules.process = globalThis.process;

globalThis.__NODE_MODULES = modules;

/** Set once the registry is installed, so an importer can depend on the side effect. */
export const __registry = true;
