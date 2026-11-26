/**
 * The proxy handler of a membrane between two realms: a proxy in one realm stands for an object of the other, and each trap asks the other realm to do the operation on the real object. The same function makes the handler in both realms, so it is self-contained: it reads nothing from the module it is written in, and the guest realm evaluates its source text (`Function.prototype.toString`).
 */

/** The built-ins of the realm a handler is made in, taken before code of the realm could replace or remove them: a handler is made long after, each time an object first crosses. */
export interface MembraneRealm {
  readonly reflect: typeof Reflect;
  readonly TypeError: TypeErrorConstructor;
  readonly Number: NumberConstructor;
  readonly String: StringConstructor;
}

/** Asks the realm that owns the object a proxy stands for to do `op` on it, with values of this realm, and returns the outcome as a value of this realm; it throws what the operation threw. */
export type FarCall = (op: string, ...args: readonly unknown[]) => unknown;

/**
 * Makes the handler of a proxy that stands for a far object.
 *
 * A proxy's target is a local stand-in, so the engine checks each answer against it: a far property that is not configurable is copied onto the target the first time it is reported or defined, and a far object that stops being extensible has its prototype and properties copied onto the target, which is then made non-extensible, so every answer stays consistent with the target.
 * @param call - Does an operation on the far object.
 * @param realm - This realm's built-ins.
 * @returns The handler.
 */
export function membraneHandler(call: FarCall, realm: MembraneRealm): ProxyHandler<object> {
  const { reflect, TypeError: SafeTypeError, Number: SafeNumber, String: SafeString } = realm;
  const isGetter = (value: unknown): value is () => unknown => typeof value === "function";
  const isSetter = (value: unknown): value is (value: unknown) => void =>
    typeof value === "function";
  const isObject = (value: unknown): value is object =>
    (typeof value === "object" && value !== null) || typeof value === "function";
  /** A local descriptor with the fields of a far one. */
  const descriptorOf = (far: unknown): PropertyDescriptor | undefined => {
    if (!isObject(far)) return undefined;
    const descriptor: PropertyDescriptor = {};
    if (reflect.has(far, "value")) {
      const value: unknown = reflect.get(far, "value");
      descriptor.value = value;
    }
    if (reflect.has(far, "writable")) descriptor.writable = reflect.get(far, "writable") === true;
    if (reflect.has(far, "enumerable")) {
      descriptor.enumerable = reflect.get(far, "enumerable") === true;
    }
    if (reflect.has(far, "configurable")) {
      descriptor.configurable = reflect.get(far, "configurable") === true;
    }
    const getter: unknown = reflect.get(far, "get");
    if (isGetter(getter)) descriptor.get = getter;
    const setter: unknown = reflect.get(far, "set");
    if (isSetter(setter)) descriptor.set = setter;

    return descriptor;
  };
  /** The far object's own keys, as a local list. */
  const keysOf = (): (string | symbol)[] => {
    const far: unknown = call("keys");
    if (!isObject(far)) return [];
    const length = SafeNumber(reflect.get(far, "length"));
    const keys: (string | symbol)[] = [];
    for (let index = 0; index < length; index += 1) {
      const key: unknown = reflect.get(far, SafeString(index));
      if (typeof key === "string" || typeof key === "symbol") keys.push(key);
    }

    return keys;
  };
  const prototypeOf = (): object | null => {
    const prototype: unknown = call("proto");

    return isObject(prototype) ? prototype : null;
  };
  /** Copies the far object's prototype and properties onto `target` and makes it non-extensible, as the far object is. */
  const settle = (target: object): void => {
    if (!reflect.isExtensible(target)) return;
    reflect.setPrototypeOf(target, prototypeOf());
    for (const key of keysOf()) {
      const descriptor = descriptorOf(call("desc", key));
      if (descriptor !== undefined) reflect.defineProperty(target, key, descriptor);
    }
    reflect.preventExtensions(target);
  };

  return {
    get: (_target, key) => call("get", key),
    set: (_target, key, value) => call("set", key, value) === true,
    has: (_target, key) => call("has", key) === true,
    deleteProperty: (_target, key) => call("del", key) === true,
    ownKeys: () => keysOf(),
    getOwnPropertyDescriptor: (target, key) => {
      const descriptor = descriptorOf(call("desc", key));
      if (
        descriptor?.configurable === false &&
        reflect.getOwnPropertyDescriptor(target, key) === undefined
      ) {
        reflect.defineProperty(target, key, descriptor);
      }

      return descriptor;
    },
    defineProperty: (target, key, descriptor) => {
      const defined = call("def", key, descriptor) === true;
      if (defined && descriptor.configurable === false) {
        reflect.defineProperty(target, key, descriptor);
      }

      return defined;
    },
    getPrototypeOf: () => prototypeOf(),
    setPrototypeOf: (_target, prototype) => call("setproto", prototype) === true,
    isExtensible: (target) => {
      const extensible = call("ext") === true;
      if (!extensible) settle(target);

      return extensible;
    },
    preventExtensions: (target) => {
      const prevented = call("prevent") === true;
      if (prevented) settle(target);

      return prevented;
    },
    apply: (_target, receiver, args: readonly unknown[]) => call("apply", receiver, ...args),
    construct: (_target, args: readonly unknown[]) => {
      const made: unknown = call("construct", ...args);
      if (!isObject(made))
        throw new SafeTypeError("a constructor across the membrane made no object");

      return made;
    },
  };
}
