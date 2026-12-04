/**
 * `vm` for a program running in a Web Worker, which can make no second JavaScript realm of the engine's own: no document to make an iframe from, and no `ShadowRealm`. A context is a realm of an embedded interpreter instead (QuickJS, compiled to WebAssembly, which the host installs before the program loads), joined to the worker's realm by a membrane (`vm/realm.ts`).
 *
 * What a context isolates, as Node's does: its global object and every built-in are its own, so code in it that replaces `Date.now`, freezes `Object.prototype` or defines globals changes nothing of the worker's; the worker's globals (`process`, `fetch`, `postMessage`, the shims' registries) are not reachable from it except through what the sandbox object gives it; and a function's constructor compiles code in the context, not in the worker. Objects cross by reference through proxies, so a host function the sandbox gives is called on the host with host values, and what it returns reaches the guest as a guest value or a proxy.
 *
 * What it does not give: the guest is a different engine (QuickJS), so a syntax or built-in newer than it is missing, and stack traces read differently; `breakOnSigint`, `microtaskMode`, `importModuleDynamically` and the module classes are not implemented; a syntax error is thrown when the code runs rather than when a `Script` is made; and, as in Node, a context is no security boundary against host objects the sandbox hands it, whose methods run with the worker's full authority. `timeout` is honoured: the interpreter checks it while the code runs.
 */
import { GuestRealm } from "./vm/realm.ts";
import type { EvaluateOptions } from "./vm/realm.ts";

/** The options `runInContext` and its relatives take that this module reads: a file name, given alone or as `filename`, and `timeout`. */
type RunOptions = string | { readonly filename?: string; readonly timeout?: number } | undefined;

/** The file name a context gives code with no name, as Node's does. */
const ANONYMOUS = "evalmachine.<anonymous>";

const DONT_CONTEXTIFY = Symbol("vm_context_no_contextify");
const USE_MAIN_CONTEXT_DEFAULT_LOADER = Symbol("vm_dynamic_import_main_context_default");

/** Constants matching Node's `node:vm.constants`. */
const constants: {
  readonly DONT_CONTEXTIFY: typeof DONT_CONTEXTIFY;
  readonly USE_MAIN_CONTEXT_DEFAULT_LOADER: typeof USE_MAIN_CONTEXT_DEFAULT_LOADER;
} = Object.freeze({
  __proto__: null,
  DONT_CONTEXTIFY,
  USE_MAIN_CONTEXT_DEFAULT_LOADER,
});

/** Every object made a context, with its realm. */
const realms = new WeakMap<object, GuestRealm>();

/** The global objects of contexts, which are contexts too. */
const globals = new WeakMap<object, GuestRealm>();

/** The evaluation options `options` names. */
function evaluateOptions(options: RunOptions): EvaluateOptions {
  if (typeof options === "string") return { filename: options };
  const filename = options?.filename ?? ANONYMOUS;

  return options?.timeout === undefined ? { filename } : { filename, timeoutMs: options.timeout };
}

/** The realm of `context`, which must be a context or a context's global object. */
function realmOf(context: unknown): GuestRealm {
  const realm =
    typeof context === "object" && context !== null
      ? (realms.get(context) ?? globals.get(context))
      : undefined;
  if (realm === undefined) {
    throw new TypeError('The "contextifiedObject" argument must be an vm.Context');
  }

  return realm;
}

/** `vm.createContext`: makes `context` (a new empty object when none is given) a context and returns it; when given `constants.DONT_CONTEXTIFY`, creates an isolated context without wrapping a sandbox object and returns its global proxy; an object that already is one is returned as it is. */
function createContext(context: object | symbol = {}): object {
  if (context === DONT_CONTEXTIFY) {
    const realm = new GuestRealm({});
    globals.set(realm.global, realm);

    return realm.global;
  }
  if (typeof context !== "object") {
    throw new TypeError('The "contextObject" argument must be an object');
  }
  if (realms.has(context) || globals.has(context)) return context;
  const realm = new GuestRealm(context);
  realms.set(context, realm);
  globals.set(realm.global, realm);

  return context;
}

/** `vm.Script`: code to run in this realm's global scope or in a context. */
class Script {
  private readonly code: string;

  private readonly options: RunOptions;

  constructor(code: string, options?: RunOptions) {
    this.code = code;
    this.options = options;
  }

  runInThisContext(): unknown {
    return (0, eval)(this.code);
  }

  runInContext(context: object, options?: RunOptions): unknown {
    return realmOf(context).evaluate(this.code, evaluateOptions(options ?? this.options));
  }

  runInNewContext(context?: object | symbol, options?: RunOptions): unknown {
    return realmOf(createContext(context)).evaluate(
      this.code,
      evaluateOptions(options ?? this.options),
    );
  }
}

/** The `vm` module: see the file comment for what a context isolates. */
export const vm = {
  constants,
  createContext,
  /** Whether `value` is a context or a context's global object. */
  isContext: (value: unknown): boolean =>
    typeof value === "object" && value !== null && (realms.has(value) || globals.has(value)),
  runInContext: (code: string, context: object, options?: RunOptions): unknown =>
    realmOf(context).evaluate(code, evaluateOptions(options)),
  runInNewContext: (code: string, context?: object | symbol, options?: RunOptions): unknown =>
    realmOf(createContext(context)).evaluate(code, evaluateOptions(options)),
  runInThisContext: (code: string): unknown => (0, eval)(code),
  Script,
};
