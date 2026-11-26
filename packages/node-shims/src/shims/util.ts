/**
 * Node's `util` for the browser: the npm polyfill plus the helpers Node has that it lacks.
 */
// The file is named, not the directory: Node, which the audit of calls loads the shims in, does not resolve a directory import.
import base from "util/util.js";

/** Node's `util.getSystemErrorName` table, for the errors a script of the CLI can meet. */
const ERRNAMES: Readonly<Record<number, string>> = {
  1: "EPERM",
  2: "ENOENT",
  4: "EINTR",
  9: "EBADF",
  11: "EAGAIN",
  12: "ENOMEM",
  13: "EACCES",
  17: "EEXIST",
  20: "ENOTDIR",
  21: "EISDIR",
  22: "EINVAL",
  24: "EMFILE",
  28: "ENOSPC",
  32: "EPIPE",
  39: "ENOTEMPTY",
  98: "EADDRINUSE",
  104: "ECONNRESET",
  110: "ETIMEDOUT",
  111: "ECONNREFUSED",
};

/** The name of the system error whose negated errno is `code`, or "UNKNOWN". */
export const getSystemErrorName = (code: number): string => ERRNAMES[Math.abs(code)] ?? "UNKNOWN";

/** The characters an ANSI escape sequence starts with and the one that ends a title sequence. */
const ESCAPE = "\u001B";
const CSI = "\u009B";
const BELL = "\u0007";

const ANSI_PATTERN = new RegExp(
  String.raw`[${ESCAPE}${CSI}][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d/#&.:=?%@~_]*)*)?${BELL})|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-ntqry=><~]))`,
  "g",
);

/** Removes ANSI escape sequences from `text`. */
export const stripVTControlCharacters = (text: unknown): string =>
  String(text).replace(ANSI_PATTERN, "");

/** Returns `text` unstyled: the browser has no terminal to colour. */
export const styleText = (format: unknown, text: string): string => text;

/** `value` as a string with lone surrogates replaced, where the engine can. */
export const toUSVString = (value: unknown): string => {
  const text = String(value);
  const wellFormed: unknown = Reflect.get(String.prototype, "toWellFormed");
  const result: unknown =
    typeof wellFormed === "function" ? Reflect.apply(wellFormed, text, []) : undefined;

  return typeof result === "string" ? result : text;
};

/** Refuses: argument parsing is not part of the browser shim. */
export const parseArgs = (): never => {
  throw new Error("util.parseArgs is not available in the browser shim");
};

export const TextEncoder_ = globalThis.TextEncoder;
export const TextDecoder_ = globalThis.TextDecoder;

/** The own enumerable keys of `value`, strings and symbols. */
function enumerableKeys(value: object): (string | symbol)[] {
  return Reflect.ownKeys(value).filter((key) =>
    Object.prototype.propertyIsEnumerable.call(value, key),
  );
}

/** Strict deep equality as Node's `util.isDeepStrictEqual`: same prototypes, own enumerable keys, `Object.is` for primitives. */
export const isDeepStrictEqual = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  if (a instanceof Date) return b instanceof Date && a.getTime() === b.getTime();
  if (a instanceof RegExp) return b instanceof RegExp && String(a) === String(b);
  if (a instanceof Map) {
    if (!(b instanceof Map) || a.size !== b.size) return false;
    for (const [key, value] of a) {
      if (!b.has(key) || !isDeepStrictEqual(value, b.get(key))) return false;
    }

    return true;
  }
  if (a instanceof Set) {
    if (!(b instanceof Set) || a.size !== b.size) return false;
    for (const value of a) if (!b.has(value)) return false;

    return true;
  }
  const keysOfA = enumerableKeys(a);
  const keysOfB = enumerableKeys(b);
  if (keysOfA.length !== keysOfB.length) return false;

  return keysOfA.every(
    (key) =>
      Object.prototype.propertyIsEnumerable.call(b, key) &&
      isDeepStrictEqual(Reflect.get(a, key), Reflect.get(b, key)),
  );
};

/** A type check that no value passes, taking the value a real one would. */
const alwaysFalse: (value: unknown) => boolean = () => false;

// The polyfill's util.types.isProxy and a few others throw "not supported in userland"; they are answered as a browser can.
const browserTypes = {
  ...base.types,
  isProxy: alwaysFalse,
  isExternal: alwaysFalse,
  isModuleNamespaceObject: (value: unknown): boolean =>
    Object.prototype.toString.call(value) === "[object Module]",
  isNativeError: (value: unknown): boolean => value instanceof Error,
  isPromise: (value: unknown): boolean => value instanceof Promise,
};

const all = {
  ...base,
  isDeepStrictEqual,
  types: browserTypes,
  getSystemErrorName,
  stripVTControlCharacters,
  styleText,
  toUSVString,
  parseArgs,
  TextEncoder: globalThis.TextEncoder,
  TextDecoder: globalThis.TextDecoder,
};

/** The polyfill's own functions, re-exported by name. */
export const {
  promisify,
  inspect,
  format,
  formatWithOptions,
  inherits,
  deprecate,
  debuglog,
  types,
  callbackify,
} = all;

/** `Array.isArray`, which is what the polyfill's `isArray` is. */
export const isArray = Array.isArray;

export default all;
