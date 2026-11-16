/**
 * Small built-ins the CLI imports but never exercises in the scripted runs; each does the harmless thing or says it is unavailable.
 */
import EventEmitter from "./events.ts";

/** `timers`: the page's own timer functions, read when this module loads (after `process.ts` has made them return Node-style timer objects). */
export const timers = {
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  setImmediate: <A extends unknown[]>(handler: (...args: A) => void, ...args: A): unknown =>
    setTimeout(handler, 0, ...args),
  clearImmediate: clearTimeout,
};

/** A histogram that records nothing. */
const emptyHistogram = {
  enable: (): void => undefined,
  disable: (): void => undefined,
  reset: (): void => undefined,
  percentile: (): number => 0,
  min: 0,
  max: 0,
  mean: 0,
  stddev: 0,
};

/** `perf_hooks`: the page's `performance`. */
export const perf_hooks = {
  performance,
  PerformanceObserver: globalThis.PerformanceObserver,
  monitorEventLoopDelay: (): typeof emptyHistogram => emptyHistogram,
};

/** A worker, which the browser shim cannot start. */
class UnavailableWorker extends EventEmitter {
  constructor() {
    super();
    throw new Error("worker_threads.Worker is not available in the browser shim");
  }
}

/** `worker_threads`: always the main thread; `Worker` throws. */
export const worker_threads = {
  isMainThread: true,
  parentPort: null,
  workerData: null,
  threadId: 0,
  Worker: UnavailableWorker,
};

/** Node's `AsyncLocalStorage`, tracking the store only through synchronous calls: an `await` inside `run` loses it. */
export class AsyncLocalStorage<T> {
  private store: T | undefined = undefined;

  /** Runs `fn` with `store` as the current store, restoring the previous one afterwards, even if `fn` throws. */
  run<R, A extends unknown[]>(store: T | undefined, fn: (...args: A) => R, ...args: A): R {
    const previous = this.store;
    this.store = store;
    try {
      return fn(...args);
    } finally {
      this.store = previous;
    }
  }

  getStore(): T | undefined {
    return this.store;
  }

  enterWith(store: T | undefined): void {
    this.store = store;
  }

  /** Runs `fn` with no store. */
  exit<R, A extends unknown[]>(fn: (...args: A) => R, ...args: A): R {
    return this.run(undefined, fn, ...args);
  }

  disable(): void {
    this.store = undefined;
  }
}

/** Node's `AsyncResource`: runs a function directly, since there is no async context to restore. */
class AsyncResource {
  runInAsyncScope<R>(
    fn: (...args: readonly never[]) => R,
    thisArg: unknown,
    ...args: readonly never[]
  ): R {
    return Reflect.apply(fn, thisArg, args);
  }
}

/** `async_hooks`: the store above and hooks that never fire. */
export const async_hooks = {
  AsyncLocalStorage,
  AsyncResource,
  createHook: (): { enable: () => void; disable: () => void } => ({
    enable: (): void => undefined,
    disable: (): void => undefined,
  }),
  executionAsyncId: (): number => 0,
  triggerAsyncId: (): number => 0,
};

/** `vm.Script`: code evaluated in the page's own global scope. */
class Script {
  private readonly code: string;

  constructor(code: string) {
    this.code = code;
  }

  runInThisContext(): unknown {
    return (0, eval)(this.code);
  }
}

/** `vm`: code runs in the page, not in a sandbox; a context is only the variables it names. */
export const vm = {
  /** Evaluates `code` as an expression with each own property of `context` in scope as a variable. */
  runInNewContext: (code: string, context: Record<string, unknown> = {}): unknown => {
    const compiled: unknown = Reflect.construct(Function, [
      ...Object.keys(context),
      `return (${code})`,
    ]);
    if (typeof compiled !== "function") throw new TypeError("vm: the code did not compile");

    return Reflect.apply(compiled, undefined, Object.values(context));
  },
  runInThisContext: (code: string): unknown => (0, eval)(code),
  Script,
  createContext: (context?: object): object => context ?? {},
  isContext: (): boolean => true,
};

/** The registry of shimmed modules the page sets up, or nothing before it has. */
const nodeModules = (): object | undefined => {
  const modules: unknown = Reflect.get(globalThis, "__NODE_MODULES");

  return typeof modules === "object" && modules !== null ? modules : undefined;
};

/** The module `id` names (a `node:` prefix is ignored) in the registry, if any. */
const registered = (id: string): unknown => {
  const modules = nodeModules();

  return modules === undefined ? undefined : Reflect.get(modules, id.replace(/^node:/, ""));
};

/** `module`: `createRequire` resolves only the shimmed built-ins. */
export const module_ = {
  createRequire: (): ((id: string) => unknown) => (id) => {
    const found = registered(id);
    const present = Boolean(found);
    if (present) return found;
    throw new Error(`require(${id}) is not available in the browser shim`);
  },
  builtinModules: [],
  isBuiltin: (name: unknown): boolean => Boolean(registered(String(name))),
};

/** A readline interface that reads nothing and prompts nowhere. */
class Interface extends EventEmitter {
  close = (): void => undefined;

  question = (): void => undefined;

  setPrompt = (): void => undefined;

  prompt = (): void => undefined;

  [Symbol.asyncIterator](): AsyncIterableIterator<string> {
    const iterator: AsyncIterableIterator<string> = {
      next: async () => Promise.resolve({ value: undefined, done: true }),
      return: async () => Promise.resolve({ value: undefined, done: true }),
      [Symbol.asyncIterator]: () => iterator,
    };

    return iterator;
  }
}

/** `readline`: an interface with no input, and terminal helpers that do nothing. */
export const readline = {
  createInterface: (): Interface => new Interface(),
  emitKeypressEvents: (): void => undefined,
  clearLine: (): void => undefined,
  cursorTo: (): void => undefined,
  moveCursor: (): void => undefined,
};
