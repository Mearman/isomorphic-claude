/**
 * Node's `events` for the browser, written here because the npm `events` package misbehaves under a single-file bundle. It implements the EventEmitter surface the CLI and its libraries use, with Node's semantics for error events and listener order.
 */

/** A listener for any event: the emitter does not know its arguments, so any function is accepted. */
export type Listener = (...args: readonly never[]) => unknown;

/** A registered listener: a `once` registration is a wrapper that remembers the function it wraps. */
type Registered = Listener & { listener?: Listener };

/** The listener limit Node applies to an emitter that has none of its own. */
const DEFAULT_MAX_LISTENERS = 10;

/** Options of `events.once` and `events.on`. */
export interface EventOptions {
  signal?: AbortSignal;
}

/** The error Node raises when an awaited event's signal aborts first. */
class AbortError extends Error {
  override name = "AbortError";

  code = "ABORT_ERR";

  constructor() {
    super("The operation was aborted");
  }
}

/** The error of an "error" event whose value is not an `Error`, carrying the value as its context. */
class UnhandledError extends Error {
  context: unknown;

  constructor(value: unknown) {
    super(`Unhandled error.${value === undefined ? "" : ` (${describe(value)})`}`);
    this.context = value;
  }
}

/** A short text for a value of unknown kind, as it appears in an error message. */
function describe(value: unknown): string {
  return typeof value === "object" && value !== null ? JSON.stringify(value) : String(value);
}

/** Whether `listener` is a `once` wrapper, which carries the function it wraps. */
function isWrapper(listener: Listener): listener is Registered & { listener: Listener } {
  return "listener" in listener && typeof listener.listener === "function";
}

/** The function a `once` wrapper wraps, or the listener itself. */
function unwrap(listener: Listener): Listener {
  return isWrapper(listener) ? listener.listener : listener;
}

export class EventEmitter {
  static defaultMaxListeners = DEFAULT_MAX_LISTENERS;

  static readonly errorMonitor: unique symbol = Symbol("events.errorMonitor");

  static captureRejections = false;

  static readonly captureRejectionSymbol: unique symbol = Symbol.for("nodejs.rejection");

  static EventEmitter = EventEmitter;

  /** The number of listeners `emitter` holds for `type`. */
  static listenerCount = (emitter: EventEmitter, type: string | symbol): number =>
    emitter.listenerCount(type);

  /** The listeners `emitter` holds for `type`, or none for an object that is not an emitter. */
  static getEventListeners = (emitter: Partial<EventEmitter>, type: string | symbol): Listener[] =>
    emitter.listeners ? emitter.listeners(type) : [];

  /** Sets the listener limit on each given emitter. */
  static setMaxListeners = (n: number, ...targets: readonly Partial<EventEmitter>[]): void => {
    for (const target of targets) target.setMaxListeners?.(n);
  };

  /** Resolves with the arguments of the next `name` event, or rejects on an "error" event or when `options.signal` aborts. */
  static once = async (
    emitter: EventEmitter,
    name: string | symbol,
    options: EventOptions = {},
  ): Promise<readonly unknown[]> =>
    new Promise((resolve, reject) => {
      const { signal } = options;
      const onAbort = (): void => {
        emitter.removeListener(name, onEvent);
        reject(new AbortError());
      };
      const onError = (error: unknown): void => {
        emitter.removeListener(name, onEvent);
        reject(error instanceof Error ? error : new UnhandledError(error));
      };
      function onEvent(...args: readonly unknown[]): void {
        if (name !== "error") emitter.removeListener("error", onError);
        resolve(args);
      }
      if (signal) {
        if (signal.aborted) {
          onAbort();

          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      emitter.once(name, onEvent);
      if (name !== "error") emitter.once("error", onError);
    });

  /** An async iterator over the argument lists of `name` events that ends with an AbortError when `options.signal` aborts. */
  static on = (
    emitter: EventEmitter,
    name: string | symbol,
    options: EventOptions = {},
  ): AsyncIterableIterator<readonly unknown[]> => {
    const { signal } = options;
    const queue: (readonly unknown[])[] = [];
    let wake: (() => void) | undefined;
    let failure: Error | null = null;
    let done = false;
    const handler = (...args: readonly unknown[]): void => {
      queue.push(args);
      wake?.();
    };
    emitter.on(name, handler);
    const onAbort = (): void => {
      done = true;
      failure = new AbortError();
      wake?.();
    };
    const cleanup = (): void => {
      emitter.removeListener(name, handler);
      signal?.removeEventListener("abort", onAbort);
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    const iterator: AsyncIterableIterator<readonly unknown[]> = {
      async next(): Promise<IteratorResult<readonly unknown[]>> {
        const queued = queue.shift();
        if (queued) return Promise.resolve({ value: queued, done: false });
        if (failure) {
          const error = failure;
          failure = null;
          cleanup();

          return Promise.reject(error);
        }
        if (done) {
          cleanup();

          return Promise.resolve({ value: undefined, done: true });
        }

        return new Promise<void>((resolve) => {
          wake = resolve;
        }).then(async () => iterator.next());
      },
      async return(): Promise<IteratorResult<readonly unknown[]>> {
        done = true;
        cleanup();

        return Promise.resolve({ value: undefined, done: true });
      },
      [Symbol.asyncIterator]() {
        return iterator;
      },
    };

    return iterator;
  };

  /** The listeners by event name, in call order. Public because libraries read it, as they do Node's. */
  _events = new Map<string | symbol, Registered[]>();

  _maxListeners: number | undefined = undefined;

  setMaxListeners(n: number): this {
    this._maxListeners = n;

    return this;
  }

  getMaxListeners(): number {
    return this._maxListeners ?? EventEmitter.defaultMaxListeners;
  }

  addListener(type: string | symbol, listener: Listener): this {
    return this.register(type, listener, false);
  }

  on(type: string | symbol, listener: Listener): this {
    return this.register(type, listener, false);
  }

  prependListener(type: string | symbol, listener: Listener): this {
    return this.register(type, listener, true);
  }

  once(type: string | symbol, listener: Listener): this {
    return this.register(type, this.wrapOnce(type, listener), false);
  }

  prependOnceListener(type: string | symbol, listener: Listener): this {
    return this.register(type, this.wrapOnce(type, listener), true);
  }

  off(type: string | symbol, listener: Listener): this {
    return this.removeListener(type, listener);
  }

  removeListener(type: string | symbol, listener: Listener): this {
    const registered = this._events.get(type);
    if (!registered) return this;
    for (let index = registered.length - 1; index >= 0; index--) {
      const entry = registered[index];
      if (entry === listener || entry?.listener === listener) {
        registered.splice(index, 1);
        if (registered.length === 0) this._events.delete(type);
        if (this._events.has("removeListener")) this.emit("removeListener", type, listener);
        break;
      }
    }

    return this;
  }

  removeAllListeners(type?: string | symbol): this {
    if (type === undefined) this._events.clear();
    else this._events.delete(type);

    return this;
  }

  /** Calls each listener of `type` with `args`; an "error" event with no listener throws, as in Node. */
  emit(type: string | symbol, ...args: readonly unknown[]): boolean {
    const registered = this._events.get(type);
    if (!registered || registered.length === 0) {
      if (type === "error") {
        const first = args[0];
        throw first instanceof Error ? first : new UnhandledError(first);
      }

      return false;
    }
    for (const listener of [...registered]) Reflect.apply(listener, this, args);

    return true;
  }

  listeners(type: string | symbol): Listener[] {
    return (this._events.get(type) ?? []).map(unwrap);
  }

  rawListeners(type: string | symbol): Listener[] {
    return [...(this._events.get(type) ?? [])];
  }

  listenerCount(type: string | symbol): number {
    return (this._events.get(type) ?? []).length;
  }

  eventNames(): (string | symbol)[] {
    return [...this._events.keys()];
  }

  private register(type: string | symbol, listener: Listener, prepend: boolean): this {
    if (typeof listener !== "function") {
      throw new TypeError(
        `The "listener" argument must be of type function. Received ${typeof listener}`,
      );
    }
    if (this._events.has("newListener") && type !== "newListener") {
      this.emit("newListener", type, unwrap(listener));
    }
    const registered = this._events.get(type) ?? [];
    this._events.set(type, registered);
    if (prepend) registered.unshift(listener);
    else registered.push(listener);

    return this;
  }

  private wrapOnce(type: string | symbol, listener: Listener): Registered {
    const wrapper: Registered = (...args: readonly never[]) => {
      this.removeListener(type, wrapper);

      return Reflect.apply(listener, this, args);
    };
    wrapper.listener = listener;

    return wrapper;
  }
}

export const once = EventEmitter.once;
export const on = EventEmitter.on;
export const getEventListeners = EventEmitter.getEventListeners;
export const setMaxListeners = EventEmitter.setMaxListeners;
export const listenerCount = EventEmitter.listenerCount;
export const errorMonitor = EventEmitter.errorMonitor;
export const defaultMaxListeners = DEFAULT_MAX_LISTENERS;

export default EventEmitter;
