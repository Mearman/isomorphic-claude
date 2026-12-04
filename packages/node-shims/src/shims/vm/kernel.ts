/**
 * The guest half of the membrane: a function the guest realm evaluates from its source text (`Function.prototype.toString`), so it is self-contained and reads nothing from this module. It keeps the guest's side of every reference that crosses: the guest objects the host holds, by id, and the proxies that stand for host objects, by the host's id.
 */
import type { FarCall, membraneHandler } from "./membrane.ts";

/** Calls the host: `op` on the host object `id`, or the bookkeeping operation `release` for it. */
export type HostCall = (op: string, id: number, ...args: readonly unknown[]) => unknown;

/** What the guest kernel offers the host. Every value it takes or returns is a guest value. */
export interface GuestKernel {
  /** What a guest object, function or symbol is, as the host decodes it: see `describe` below. */
  readonly describe: (value: unknown) => string;
  /** The guest object the host holds as `id`. */
  readonly object: (id: number) => unknown;
  /** The guest proxy of the host object `id`, of kind `a` (array), `f` (function) or `o`. */
  readonly proxy: (id: number, kind: string) => unknown;
  /** The guest symbol a host tag names. */
  readonly symbol: (tag: string) => symbol;
  /** Lets go of the guest object `id`: the host holds it no longer. */
  readonly release: (id: number) => void;
  /** Does `op` on the guest object `id`, as the host's membrane asks. */
  readonly op: (op: string, id: number, ...args: readonly unknown[]) => unknown;
  /** Makes `key` of the guest's global object read and write the host's sandbox property `key`, the sandbox being host object `sandboxId`. */
  readonly mirror: (sandboxId: number, key: string | symbol) => void;
  /** The global properties the guest's code has added or replaced since the last call, other than mirrored ones. */
  readonly changed: () => (string | symbol)[];
}

/** The guest's `Reflect` and global object, as the kernel takes them. */
export interface KernelIntrinsics {
  readonly reflect: typeof Reflect;
  readonly global: object;
}

/** The names of the well-known symbols, the same in every realm by name: `Symbol[name]`. */
export const WELL_KNOWN_SYMBOLS = [
  "asyncIterator",
  "hasInstance",
  "isConcatSpreadable",
  "iterator",
  "match",
  "matchAll",
  "replace",
  "search",
  "species",
  "split",
  "toPrimitive",
  "toStringTag",
  "unscopables",
] as const;

/**
 * Makes the guest kernel.
 *
 * A description is `n` for null, `h<id>` for a proxy of the host object `id`, `a<id>`, `f<id>`, `m<id>` or `o<id>` for the guest array, function, WeakMap/WeakSet or other object the host now holds as `id`, `w<name>` for a well-known symbol, `r<key>` for a symbol of the global registry, `t<id>` for a symbol the host made (tagged `t<id>|<description>` when the host sends it), and `s<id>|<description>` for a symbol the guest made.
 * @param hostCall - Calls the host.
 * @param makeHandler - The membrane's handler factory, evaluated in the guest.
 * @param wellKnown - The names of the well-known symbols.
 * @param intrinsics - The guest's own objects, as they are before any guest code runs: code may later replace either global binding.
 * @returns The kernel.
 */
export function guestKernel(
  hostCall: HostCall,
  makeHandler: typeof membraneHandler,
  wellKnown: readonly string[],
  intrinsics: KernelIntrinsics,
): GuestKernel {
  const { reflect, global } = intrinsics;
  // Taken now, before any guest code runs: code may replace or delete these globals (the CLI's workflow prelude removes WeakRef), and the kernel reads them long after.
  const {
    WeakRef: SafeWeakRef,
    Proxy: SafeProxy,
    Symbol: SafeSymbol,
    String: SafeString,
    Number: SafeNumber,
    TypeError: SafeTypeError,
    ReferenceError: SafeReferenceError,
    Array: SafeArray,
    Object: SafeObject,
    WeakMap: SafeWeakMap,
    WeakSet: SafeWeakSet,
  } = globalThis;
  const isArray = SafeArray.isArray.bind(SafeArray);
  const sameValue = SafeObject.is.bind(SafeObject);
  const weakMapHas: unknown = reflect.get(SafeWeakMap.prototype, "has");
  const weakSetHas: unknown = reflect.get(SafeWeakSet.prototype, "has");
  const isWeakCollection = (value: object): boolean => {
    if (typeof weakMapHas === "function") {
      try {
        reflect.apply(weakMapHas, value, [value]);

        return true;
      } catch {
        // Fall through to WeakSet check.
      }
    }
    if (typeof weakSetHas === "function") {
      try {
        reflect.apply(weakSetHas, value, [value]);

        return true;
      } catch {
        return false;
      }
    }

    return false;
  };
  const membraneRealm = {
    reflect,
    TypeError: SafeTypeError,
    Number: SafeNumber,
    String: SafeString,
  };
  const guestIds = new WeakMap<object, number>();
  const guestById = new Map<number, object>();
  let nextGuestId = 1;
  const proxies = new Map<number, WeakRef<object>>();
  const proxyIds = new WeakMap<object, number>();
  const released = new FinalizationRegistry<number>((id) => {
    if (proxies.get(id)?.deref() !== undefined) return;
    proxies.delete(id);
    hostCall("release", id);
  });
  const symbolIds = new Map<symbol, string>();
  const symbolsByTag = new Map<string, symbol>();
  let nextSymbolId = 1;
  const symbolNamed = (name: string): unknown => reflect.get(SafeSymbol, name);
  /** What a global property holds: its value, or its getter, without calling the getter. */
  const held = (key: string | symbol): unknown => {
    const descriptor = reflect.getOwnPropertyDescriptor(global, key);
    if (descriptor === undefined) return undefined;
    const value: unknown = "value" in descriptor ? descriptor.value : descriptor.get;

    return value;
  };
  const baseline = new Map<string | symbol, unknown>();
  for (const key of reflect.ownKeys(global)) baseline.set(key, held(key));
  const mirrored = new Set<string | symbol>();
  const exported = new Set<string | symbol>();
  const isObject = (value: unknown): value is object =>
    (typeof value === "object" && value !== null) || typeof value === "function";
  const describeSymbol = (value: symbol): string => {
    const name = wellKnown.find((candidate) => symbolNamed(candidate) === value);
    if (name !== undefined) return `w${name}`;
    const key = SafeSymbol.keyFor(value);
    if (key !== undefined) return `r${key}`;
    const known = symbolIds.get(value);
    if (known !== undefined) return known;
    const tag = `s${SafeString(nextSymbolId)}`;
    nextSymbolId += 1;
    symbolIds.set(value, tag);
    symbolsByTag.set(tag, value);

    return `${tag}|${value.description ?? ""}`;
  };
  /** The local stand-in a proxy of kind `kind` is made over: an array, a constructor without a `prototype` property, or a plain object. */
  const standIn = (kind: string): object => {
    if (kind === "a") return [];
    if (kind === "f") {
      return function farFunction() {
        // Never called: the proxy's apply and construct traps call the far function.
      }.bind(undefined);
    }

    return {};
  };
  const keyOf = (key: unknown): string | symbol =>
    typeof key === "symbol" ? key : SafeString(key);
  const target = (id: number): object => {
    const value = guestById.get(id);
    if (value === undefined) throw new SafeReferenceError(`no guest object ${SafeString(id)}`);

    return value;
  };
  const operations: Readonly<Record<string, (value: object, args: readonly unknown[]) => unknown>> =
    {
      get: (value, [key]) => {
        const got: unknown = reflect.get(value, keyOf(key));

        return got;
      },
      set: (value, [key, item]) => reflect.set(value, keyOf(key), item),
      has: (value, [key]) => reflect.has(value, keyOf(key)),
      del: (value, [key]) => reflect.deleteProperty(value, keyOf(key)),
      keys: (value) => reflect.ownKeys(value),
      desc: (value, [key]) => reflect.getOwnPropertyDescriptor(value, keyOf(key)),
      def: (value, [key, descriptor]) =>
        isObject(descriptor) && reflect.defineProperty(value, keyOf(key), descriptor),
      proto: (value) => reflect.getPrototypeOf(value),
      setproto: (value, [prototype]) =>
        reflect.setPrototypeOf(value, isObject(prototype) ? prototype : null),
      ext: (value) => reflect.isExtensible(value),
      prevent: (value) => reflect.preventExtensions(value),
      apply: (value, [receiver, ...args]) => {
        if (typeof value !== "function") throw new SafeTypeError("not a function");

        const returned: unknown = reflect.apply(value, receiver, args);

        return returned;
      },
      construct: (value, args) => {
        if (typeof value !== "function") throw new SafeTypeError("not a constructor");

        const made: unknown = reflect.construct(value, args);

        return made;
      },
    };

  return {
    describe: (value) => {
      if (typeof value === "symbol") return describeSymbol(value);
      if (!isObject(value)) return "n";
      const host = proxyIds.get(value);
      if (host !== undefined) return `h${SafeString(host)}`;
      let id = guestIds.get(value);
      if (id === undefined) {
        id = nextGuestId;
        nextGuestId += 1;
        guestIds.set(value, id);
      }
      guestById.set(id, value);
      const kind = isWeakCollection(value)
        ? "m"
        : isArray(value)
          ? "a"
          : typeof value === "function"
            ? "f"
            : "o";

      return `${kind}${SafeString(id)}`;
    },
    object: (id) => target(id),
    proxy: (id, kind) => {
      const live = proxies.get(id)?.deref();
      if (live !== undefined) return live;
      const call: FarCall = (op, ...args) => hostCall(op, id, ...args);
      const made = new SafeProxy(standIn(kind), makeHandler(call, membraneRealm));
      proxies.set(id, new SafeWeakRef(made));
      proxyIds.set(made, id);
      released.register(made, id);

      return made;
    },
    symbol: (tag) => {
      if (tag.startsWith("w")) {
        const value = symbolNamed(tag.slice(1));
        if (typeof value === "symbol") return value;
      }
      if (tag.startsWith("r")) return SafeSymbol.for(tag.slice(1));
      const bar = tag.indexOf("|");
      const key = bar < 0 ? tag : tag.slice(0, bar);
      const known = symbolsByTag.get(key);
      if (known !== undefined) return known;
      const made = SafeSymbol(bar < 0 ? undefined : tag.slice(bar + 1));
      symbolsByTag.set(key, made);
      symbolIds.set(made, key);

      return made;
    },
    release: (id) => {
      guestById.delete(id);
    },
    op: (op, id, ...args) => {
      const operation = operations[op];
      if (operation === undefined) throw new SafeTypeError(`no membrane operation ${op}`);

      return operation(target(id), args);
    },
    mirror: (sandboxId, key) => {
      mirrored.add(key);
      reflect.defineProperty(global, key, {
        get: () => hostCall("get", sandboxId, key),
        set: (value: unknown) => {
          hostCall("set", sandboxId, key, value);
        },
        configurable: true,
        enumerable: true,
      });
    },
    changed: () => {
      const keys: (string | symbol)[] = [];
      for (const key of reflect.ownKeys(global)) {
        if (mirrored.has(key) || exported.has(key)) continue;
        // SameValue, so a global that holds NaN matches its baseline.
        if (baseline.has(key) && sameValue(baseline.get(key), held(key))) continue;
        exported.add(key);
        keys.push(key);
      }

      return keys;
    },
  };
}
