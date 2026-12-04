/**
 * A `vm` context as a realm of its own: a QuickJS context in the interpreter the host installs, joined to this realm by a membrane. The guest has its own global object and its own built-ins, so what its code does to them (replacing `Date.now`, freezing `Object.prototype`) stays in it, as in Node.
 *
 * Values cross by reference: a host object reaches the guest as a proxy whose every operation is done on the host object, and a guest object reaches the host the same way, so identity holds in both directions (an object that crosses and comes back is the same object). The sandbox object is the guest's global scope: each of its properties is a global of the guest, read and written through, and each global the guest's code adds or replaces becomes a property of the sandbox that reads and writes the guest's.
 *
 * Promise jobs the guest queues run in a microtask of this realm after the call into the guest that queued them returns, so a guest promise settles in the same turn as a host one would.
 */
import type {
  QuickJSContext,
  QuickJSHandle,
  QuickJSRuntime,
  QuickJSWASMModule,
} from "quickjs-emscripten-core";
import { guestKernel, WELL_KNOWN_SYMBOLS } from "./kernel.ts";
import type { GuestKernel } from "./kernel.ts";
import { membraneHandler } from "./membrane.ts";
import type { MembraneRealm } from "./membrane.ts";

declare global {
  /** The QuickJS interpreter `vm` contexts run in, which the host installs before the bundle loads (`node-shims/interpreter/install.ts`). */
  var __VM_INTERPRETER: QuickJSWASMModule | undefined;
}

/** The kernel's methods, by name, as the host calls them. */
type KernelMethod = keyof GuestKernel;

/** Options of one evaluation. */
export interface EvaluateOptions {
  /** The name the guest's stack traces give the code. */
  readonly filename: string;
  /** Milliseconds after which the evaluation is interrupted, as Node's `timeout` option. */
  readonly timeoutMs?: number;
}

/** The one QuickJS runtime every context shares, made on first use. */
let sharedRuntime: QuickJSRuntime | undefined;

/** The runtime contexts are made in; throws when no interpreter is installed. */
function runtime(): QuickJSRuntime {
  if (sharedRuntime !== undefined) return sharedRuntime;
  const interpreter = globalThis.__VM_INTERPRETER;
  if (interpreter === undefined) {
    throw new Error(
      "vm: no JavaScript interpreter is installed for contexts; the host installs one (installVmInterpreter) before it loads the program",
    );
  }
  sharedRuntime = interpreter.newRuntime();

  return sharedRuntime;
}

/** The realms whose guest code may have run, so their new globals are exported after a pump. */
const liveRealms = new Set<WeakRef<GuestRealm>>();

/** Each host-side guest proxy mapped back to the guest realm and object id that own it. */
const guestOrigins = new WeakMap<
  object,
  { readonly realm: GuestRealm; readonly id: number; readonly weak: boolean }
>();

/** Disposes a collected realm's QuickJS context: nothing of the realm is reachable, so no proxy can call into it again. */
const collected = new FinalizationRegistry<{
  readonly context: QuickJSContext;
  readonly kernel: QuickJSHandle;
  readonly passThrough: QuickJSHandle;
  readonly self: WeakRef<GuestRealm>;
}>(({ context, kernel, passThrough, self }) => {
  liveRealms.delete(self);
  passThrough.dispose();
  kernel.dispose();
  context.dispose();
});

/** Whether a promise-job pump is already queued for the shared runtime. */
let pumpQueued = false;

/** Runs every pending guest job, in a microtask of this realm, until none is left, then exports the globals the jobs defined. Queued only while a job is pending, so a pump that queues nothing ends the chain. */
function queuePump(): void {
  if (pumpQueued || !runtime().hasPendingJob()) return;
  pumpQueued = true;
  queueMicrotask(() => {
    pumpQueued = false;
    const shared = runtime();
    while (shared.hasPendingJob()) {
      const outcome = shared.executePendingJobs();
      // A job that throws has already settled its promise as rejected; the handle is only the guest's copy of the error.
      if (outcome.error !== undefined) outcome.error.dispose();
    }
    for (const realm of liveRealms) realm.deref()?.exportGlobals();
  });
}

/** Whether `value` can be the target of a property operation. */
function isObject(value: unknown): value is object {
  return (typeof value === "object" && value !== null) || typeof value === "function";
}

/** The error of code interrupted at its timeout, as Node's. */
class ScriptTimeoutError extends Error {
  readonly code = "ERR_SCRIPT_EXECUTION_TIMEOUT";

  constructor(timeoutMs: number) {
    super(`Script execution timed out after ${String(timeoutMs)}ms`);
  }
}

/** This realm's built-ins, for the handlers of the proxies that stand for guest objects. */
const HOST_REALM: MembraneRealm = { reflect: Reflect, TypeError, Number, String };

/** The local stand-in a proxy of kind `kind` is made over: an array, a constructor without a `prototype` property, or a plain object. */
function standIn(kind: string): object {
  if (kind === "a") return [];
  if (kind === "f") {
    return function farFunction(): void {
      // Never called: the proxy's apply and construct traps call the far function.
    }.bind(undefined);
  }

  return {};
}

/** One guest realm and the host side of its membrane. */
export class GuestRealm {
  /** The proxy of the guest's global object. */
  readonly global: object;

  private readonly context: QuickJSContext;

  private readonly kernel: QuickJSHandle;

  private readonly passThrough: QuickJSHandle;

  private readonly hostIds = new WeakMap<object, number>();

  private readonly hostById = new Map<number, object>();

  private nextHostId = 1;

  private readonly proxies = new Map<number, WeakRef<object>>();

  private readonly proxyIds = new WeakMap<object, number>();

  private readonly released = new FinalizationRegistry<number>((id) => {
    if (this.proxies.get(id)?.deref() !== undefined) return;
    this.proxies.delete(id);
    this.callKernel("release", [this.context.newNumber(id)]).dispose();
  });

  private readonly guestSymbols = new Map<string, symbol>();

  private readonly symbolTags = new Map<symbol, string>();

  private nextSymbolId = 1;

  private readonly sandboxId: number;

  private readonly mirrored = new Set<string | symbol>();

  private readonly exported = new Set<string | symbol>();

  private readonly sandbox: object;

  constructor(sandbox: object) {
    this.sandbox = sandbox;
    this.context = runtime().newContext();
    // The interpreter keeps this function for the life of the QuickJS context, so it holds the realm weakly: the realm can be collected, and its context disposed, once nothing of it is reachable.
    const self = new WeakRef(this);
    const context = this.context;
    const hostCall = context.newFunction("hostCall", (op, id, ...args) => {
      const realm = self.deref();
      if (realm === undefined) return { error: context.newError("vm: the context was collected") };
      try {
        return realm.toGuest(
          realm.perform(
            realm.context.getString(op),
            realm.context.getNumber(id),
            args.map((arg) => realm.toHost(arg)),
          ),
        );
      } catch (error) {
        return { error: realm.toGuest(error) };
      }
    });
    const factory = this.unwrap(
      this.context.evalCode(
        `(hostCall) => (${guestKernel.toString()})(hostCall, (${membraneHandler.toString()}), ${JSON.stringify(WELL_KNOWN_SYMBOLS)}, { reflect: Reflect, global: globalThis })`,
        "vm-kernel",
        { type: "global" },
      ),
    );
    this.kernel = this.unwrap(this.context.callFunction(factory, this.context.undefined, hostCall));
    this.passThrough = this.unwrap(
      this.context.evalCode("(x) => x", "vm-pass", { type: "global" }),
    );
    factory.dispose();
    hostCall.dispose();
    this.sandboxId = this.hostId(sandbox);
    const global = this.toHost(this.context.global);
    if (!isObject(global)) throw new TypeError("vm: the guest has no global object");
    this.global = global;
    liveRealms.add(self);
    collected.register(this, {
      context: this.context,
      kernel: this.kernel,
      passThrough: this.passThrough,
      self,
    });
  }

  /** Evaluates `code` as a script in the guest's global scope and returns its completion value. */
  evaluate(code: string, options: Readonly<EvaluateOptions>): unknown {
    this.mirrorSandbox();
    const shared = runtime();
    const deadline =
      options.timeoutMs === undefined ? undefined : performance.now() + options.timeoutMs;
    if (deadline !== undefined) shared.setInterruptHandler(() => performance.now() > deadline);
    try {
      const outcome = this.context.evalCode(code, options.filename, { type: "global" });
      if (outcome.error !== undefined && deadline !== undefined && performance.now() > deadline) {
        outcome.error.dispose();
        throw new ScriptTimeoutError(options.timeoutMs ?? 0);
      }

      return this.toHost(this.unwrap(outcome), true);
    } finally {
      if (deadline !== undefined) shared.removeInterruptHandler();
      this.exportGlobals();
      queuePump();
    }
  }

  /** Makes each sandbox property that is not yet a guest global one, read and written through. */
  private mirrorSandbox(): void {
    for (const key of Reflect.ownKeys(this.sandbox)) {
      if (this.mirrored.has(key) || this.exported.has(key)) continue;
      this.mirrored.add(key);
      this.callKernel("mirror", [
        this.context.newNumber(this.sandboxId),
        this.toGuest(key),
      ]).dispose();
    }
  }

  /** Makes each global the guest's code has added or replaced a sandbox property that reads and writes it. */
  exportGlobals(): void {
    const changed = this.toHost(this.callKernel("changed", []), true);
    if (!Array.isArray(changed)) return;
    for (const key of changed) {
      if ((typeof key !== "string" && typeof key !== "symbol") || this.mirrored.has(key)) continue;
      this.exported.add(key);
      Reflect.defineProperty(this.sandbox, key, {
        get: (): unknown => {
          const value: unknown = Reflect.get(this.global, key);

          return value;
        },
        set: (value: unknown) => {
          Reflect.set(this.global, key, value);
        },
        configurable: true,
        enumerable: true,
      });
    }
  }

  /** Does `op` on the host object `id` for the guest's membrane, with host values. */
  private perform(op: string, id: number, args: readonly unknown[]): unknown {
    if (op === "release") {
      const value = this.hostById.get(id);
      this.hostById.delete(id);
      if (value !== undefined) this.hostIds.delete(value);

      return undefined;
    }
    const value = this.hostById.get(id);
    if (value === undefined) throw new ReferenceError(`vm: no host object ${String(id)}`);
    const [first, second] = args;
    const key = typeof first === "symbol" ? first : String(first);
    switch (op) {
      case "get":
        return Reflect.get(value, key);
      case "set":
        return Reflect.set(value, key, second);
      case "has":
        return Reflect.has(value, key);
      case "del":
        return Reflect.deleteProperty(value, key);
      case "keys":
        return Reflect.ownKeys(value);
      case "desc":
        return Reflect.getOwnPropertyDescriptor(value, key);
      case "def":
        return isObject(second) && Reflect.defineProperty(value, key, second);
      case "proto":
        return Reflect.getPrototypeOf(value);
      case "setproto":
        return Reflect.setPrototypeOf(value, isObject(first) ? first : null);
      case "ext":
        return Reflect.isExtensible(value);
      case "prevent":
        return Reflect.preventExtensions(value);
      case "apply":
        if (typeof value !== "function") throw new TypeError("vm: not a function");

        return Reflect.apply(value, first, args.slice(1));
      case "construct":
        if (typeof value !== "function") throw new TypeError("vm: not a constructor");

        return Reflect.construct(value, args);
      default:
        throw new TypeError(`vm: no membrane operation ${op}`);
    }
  }

  /** The id the guest knows the host object `value` by. */
  private hostId(value: object): number {
    const known = this.hostIds.get(value);
    if (known !== undefined) return known;
    const id = this.nextHostId;
    this.nextHostId += 1;
    this.hostIds.set(value, id);
    this.hostById.set(id, value);

    return id;
  }

  /** A guest handle for the host value `value`; the caller owns it. */
  private toGuest(value: unknown): QuickJSHandle {
    const context = this.context;
    switch (typeof value) {
      case "undefined":
        return context.undefined;
      case "boolean":
        return value ? context.true : context.false;
      case "number":
        return context.newNumber(value);
      case "string":
        return context.newString(value);
      case "bigint":
        return context.newBigInt(value);
      case "symbol":
        return this.callKernel("symbol", [context.newString(this.symbolTag(value))]);
      case "object":
      case "function":
        break;
    }
    // What is left is null or an object: typeof gave "object" or "function".
    if (!isObject(value)) return context.null;
    const guest = this.proxyIds.get(value);
    if (guest !== undefined) return this.callKernel("object", [context.newNumber(guest)]);
    const origin = guestOrigins.get(value);
    if (origin?.weak === true) {
      return this.adoptHandle(origin.realm.rawObject(origin.id));
    }
    const kind = Array.isArray(value) ? "a" : typeof value === "function" ? "f" : "o";

    return this.callKernel("proxy", [
      context.newNumber(this.hostId(value)),
      context.newString(kind),
    ]);
  }

  /** The tag the guest kernel decodes a host symbol from. */
  private symbolTag(value: symbol): string {
    const name = WELL_KNOWN_SYMBOLS.find((candidate) => Symbol[candidate] === value);
    if (name !== undefined) return `w${name}`;
    const key = Symbol.keyFor(value);
    if (key !== undefined) return `r${key}`;
    const known = this.symbolTags.get(value);
    if (known !== undefined) return known;
    const tag = `t${String(this.nextSymbolId)}`;
    this.nextSymbolId += 1;
    this.symbolTags.set(value, tag);
    this.guestSymbols.set(tag, value);

    return `${tag}|${value.description ?? ""}`;
  }

  /** The host value for the guest handle `handle`, which the caller still owns unless `consume` is set. */
  private toHost(handle: QuickJSHandle, consume = false): unknown {
    try {
      return this.decode(handle);
    } finally {
      if (consume) handle.dispose();
    }
  }

  private decode(handle: QuickJSHandle): unknown {
    const context = this.context;
    const type = context.typeof(handle);
    switch (type) {
      case "undefined":
        return undefined;
      case "boolean":
        return context.dump(handle) === true;
      case "number":
        return context.getNumber(handle);
      case "string":
        return context.getString(handle);
      case "bigint":
        return context.getBigInt(handle);
      default:
    }
    const described = this.callKernel("describe", [handle.dup()]);
    const tag = context.getString(described);
    described.dispose();

    return this.fromTag(tag);
  }

  /** The host value a kernel description names. */
  private fromTag(tag: string): unknown {
    const kind = tag.charAt(0);
    const rest = tag.slice(1);
    if (kind === "n") return null;
    if (kind === "h") return this.hostById.get(Number(rest));
    if (kind === "w") return Reflect.get(Symbol, rest);
    if (kind === "r") return Symbol.for(rest);
    if (kind === "s" || kind === "t") {
      const bar = rest.indexOf("|");
      const key = `${kind}${bar < 0 ? rest : rest.slice(0, bar)}`;
      const known = this.guestSymbols.get(key);
      if (known !== undefined) return known;
      const made = Symbol(bar < 0 ? undefined : rest.slice(bar + 1));
      this.guestSymbols.set(key, made);
      this.symbolTags.set(made, key);

      return made;
    }

    return this.guestProxy(Number(rest), kind);
  }

  /** A fresh handle in the guest's own context pointing to its guest object `id`. */
  private rawObject(id: number): QuickJSHandle {
    return this.callKernel("object", [this.context.newNumber(id)]);
  }

  /** Transfers a handle from another realm in the shared QuickJS runtime into one owned by this context. */
  private adoptHandle(foreignHandle: QuickJSHandle): QuickJSHandle {
    try {
      return this.unwrap(
        this.context.callFunction(this.passThrough, this.context.undefined, foreignHandle),
      );
    } finally {
      foreignHandle.dispose();
    }
  }

  /** The host proxy of the guest object `id`. */
  private guestProxy(id: number, kind: string): object {
    const live = this.proxies.get(id)?.deref();
    if (live !== undefined) return live;
    const made = new Proxy(
      standIn(kind),
      membraneHandler((op, ...args) => this.guestOp(op, id, args), HOST_REALM),
    );
    this.proxies.set(id, new WeakRef(made));
    this.proxyIds.set(made, id);
    guestOrigins.set(made, { realm: this, id, weak: kind === "m" });
    this.released.register(made, id);

    return made;
  }

  /** Does `op` on the guest object `id` and returns the outcome as a host value. */
  private guestOp(op: string, id: number, args: readonly unknown[]): unknown {
    if (op === "apply" || op === "construct") this.mirrorSandbox();
    const handles = [
      this.context.newString(op),
      this.context.newNumber(id),
      ...args.map((arg) => this.toGuest(arg)),
    ];

    return this.toHost(this.callKernel("op", handles), true);
  }

  /** Calls a kernel method with handles it takes ownership of; returns the result handle, which the caller owns, or throws the guest's error as a host value. */
  private callKernel(method: KernelMethod, args: readonly QuickJSHandle[]): QuickJSHandle {
    const context = this.context;
    const fn = context.getProp(this.kernel, method);
    try {
      return this.unwrap(context.callFunction(fn, this.kernel, ...args));
    } finally {
      fn.dispose();
      for (const arg of args) arg.dispose();
      queuePump();
    }
  }

  /** The value of an outcome, or its error thrown as a host value. */
  private unwrap(outcome: ReturnType<QuickJSContext["evalCode"]>): QuickJSHandle {
    if (outcome.error === undefined) return outcome.value;
    throw this.toHost(outcome.error, true);
  }
}
