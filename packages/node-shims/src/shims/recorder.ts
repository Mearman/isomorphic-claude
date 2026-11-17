/**
 * Records which functions of the shimmed built-ins a program calls, for the audit that compares them with what the shims provide. It is installed only when the host page sets `globalThis.__SHIM_RECORDER` before the bundle loads; without one nothing here runs and the modules are the plain shim objects.
 *
 * A function the shim has is recorded as `call` when it is called. A member the shim lacks gets a function that records `missing` and throws, so the audit sees the call the program makes; a probe for such a member (`typeof fs.opendir`) is recorded the same way only when the program then calls it. The names the bundler's interop reads (`default`, `__esModule`, `then`) and every symbol pass through.
 */

/** One call the program made. */
export interface CallRecord {
  /** The module, as the program requires it: `fs`, `fs/promises`, `child_process`, `os` or `process`. */
  readonly module: string;
  /** The member called. */
  readonly member: string;
  /** Whether the shim has the member (`call`), has it but it does nothing yet (`inert`: the function carries `inert: true`), or the program called one it lacks (`missing`). */
  readonly kind: "call" | "inert" | "missing";
}

/** What receives the records. */
export type CallRecorder = (record: Readonly<CallRecord>) => void;

declare global {
  /** Set by a host that wants the calls the program makes; read once, when the registry is installed. */
  var __SHIM_RECORDER: CallRecorder | undefined;
  /** `recordModule`, put there by the registry when a recorder is set, for the wrappers the bundle makes of the shim modules. */
  var __SHIM_RECORD_MODULE: typeof recordModule | undefined;
}

const PASS_THROUGH = new Set(["default", "__esModule", "then", "constructor", "prototype"]);

/** Whether a member name is one the audit records. */
const isRecorded = (key: string | symbol): key is string =>
  typeof key === "string" && !PASS_THROUGH.has(key);

/** A function that records itself as missing and throws when called. */
function missingMember(name: string, member: string, record: CallRecorder): () => never {
  return () => {
    record({ module: name, member, kind: "missing" });
    throw new Error(`${name}.${member} is not available in the browser shim`);
  };
}

/** `target` with its functions recording their calls under `name`; `nested` names members that are modules of their own (`fs.promises`) and are recorded under the name it maps them to. */
export function recordModule<T extends object>(
  name: string,
  target: T,
  record: CallRecorder,
  nested: ReadonlyMap<string, string> = new Map(),
): T {
  return new Proxy(target, {
    get: (object, key) => {
      const value: unknown = Reflect.get(object, key, object);
      if (!isRecorded(key)) return value;
      if (!(key in object)) return missingMember(name, key, record);
      const inner = nested.get(key);
      if (inner !== undefined && typeof value === "object" && value !== null) {
        return recordModule(inner, value, record);
      }
      if (typeof value !== "function") return value;
      const kind = Reflect.get(value, "inert") === true ? "inert" : "call";

      // A proxy of the function itself, so a class stays constructible and keeps its statics and prototype.
      return new Proxy(value, {
        apply: (method, _receiver, args: readonly unknown[]) => {
          record({ module: name, member: key, kind });

          const result: unknown = Reflect.apply(method, object, args);

          return result;
        },
        construct: (method, args: readonly unknown[], newTarget) => {
          record({ module: name, member: key, kind });

          const made: unknown = Reflect.construct(method, args, newTarget);
          if (typeof made !== "object" || made === null) throw new TypeError("not an object");

          return made;
        },
      });
    },
  });
}
