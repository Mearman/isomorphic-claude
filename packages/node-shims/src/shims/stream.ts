/**
 * A small Node `stream`: Readable, Writable, Duplex, Transform and PassThrough with the event behaviour the CLI and the shimmed child processes rely on (data, end, finish, close, error, pipe, async iteration). Written in place of a polyfill because the npm ones initialise circularly under a single-file bundle.
 */
import { Buffer } from "buffer";
import { toBuffer } from "./bytes.ts";
import EventEmitter from "./events.ts";
import type { Listener } from "./events.ts";

/** The size a `_read` call is asked for, as in Node's default high-water mark. */
const READ_SIZE = 16_384;

/** The encoding a write reports to the user's `write` function: chunks are always handed over as bytes. */
const WRITE_ENCODING = "buffer";

/** The callback of a write: called with an error when the write failed. */
export type WriteCallback = (error?: Error | null) => void;

/** The callback of a transform: called with an error, or with the data to push. */
export type TransformCallback = (error?: Error | null, data?: unknown) => void;

/** The part of a writable that `pipe` needs: a place to write chunks and, optionally, to end. */
export interface WritableDestination {
  write: (chunk: unknown) => unknown;
  end?: () => unknown;
}

/** The `destroy` option of any stream: runs when the stream is destroyed, and calls back with the error to emit, if any. */
export type DestroyOption = (this: Stream, error: Error | null, callback: WriteCallback) => void;

/** Options of a Readable: its source of chunks and its mode. */
export interface ReadableOptions {
  objectMode?: boolean;
  read?: (this: Readable | Duplex, size: number) => void;
  destroy?: DestroyOption;
}

/** Options of a Writable: how a chunk is consumed and what runs before `finish`. */
export interface WritableOptions {
  write?: (
    this: Writable | Duplex,
    chunk: unknown,
    encoding: string,
    callback: WriteCallback,
  ) => void;
  /** Consumes several chunks at once; used, as in Node, only when there is no `write`. */
  writev?: (
    this: Writable | Duplex,
    chunks: readonly { chunk: unknown; encoding: string }[],
    callback: WriteCallback,
  ) => void;
  final?: (this: Writable | Duplex, callback: () => void) => void;
  destroy?: DestroyOption;
}

/** Options of a Duplex: those of both sides. */
export interface DuplexOptions extends ReadableOptions, WritableOptions {}

/** Options of a Transform: the duplex ones plus its two steps. */
export interface TransformOptions extends DuplexOptions {
  transform?: (
    this: Transform,
    chunk: unknown,
    encoding: string,
    callback: TransformCallback,
  ) => void;
  flush?: (this: Transform, callback: TransformCallback) => void;
}

/** A callback of `finished` and `pipeline`: called once, with the error if there was one. */
export type StreamCallback = (error?: Error | null) => void;

/** Options of `finished` and `pipeline`: supports `signal` cancellation; other Node stream flags are accepted. */
export interface FinishedOptions {
  readonly signal?: AbortSignal | undefined;
  readonly [key: string]: unknown;
}

/** Whether `value` is an options object passed to `finished` or `pipeline` rather than a stream. */
function isOptionsObject(value: unknown): value is FinishedOptions {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof EventEmitter) &&
    typeof Reflect.get(value, "on") !== "function" &&
    typeof Reflect.get(value, "pipe") !== "function" &&
    typeof Reflect.get(value, "write") !== "function" &&
    !(Symbol.asyncIterator in value)
  );
}

/** Subset of `AbortSignal` needed for `finished` and `pipeline` cancellation. */
type AbortSignalLike = Pick<
  AbortSignal,
  "aborted" | "reason" | "addEventListener" | "removeEventListener"
>;

/** Type guard for an `AbortSignal`-compatible object. */
function isAbortSignalLike(value: unknown): value is AbortSignalLike {
  return (
    typeof value === "object" &&
    value !== null &&
    "aborted" in value &&
    typeof Reflect.get(value, "addEventListener") === "function" &&
    typeof Reflect.get(value, "removeEventListener") === "function"
  );
}

/** Extracts an `Error` representing an aborted `AbortSignal`. */
function abortErrorOf(signal: AbortSignalLike): Error {
  if (signal.reason instanceof Error) return signal.reason;

  return new DOMException("The operation was aborted", "AbortError");
}

/** Reads an `AbortSignal` from an options object when present. */
function signalOf(options: FinishedOptions | undefined): AbortSignalLike | undefined {
  if (options === undefined) return undefined;
  const candidate: unknown = options.signal;

  return isAbortSignalLike(candidate) ? candidate : undefined;
}

/** Type guard for an object exposing EventEmitter's `.on` subscription method. */
function isEventEmitterLike(value: unknown): value is Pick<EventEmitter, "on"> {
  return (
    typeof value === "object" && value !== null && typeof Reflect.get(value, "on") === "function"
  );
}

/** Whether `value` exposes an async iterator (such as a `ReadableStream` or generator). */
function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return typeof value === "object" && value !== null && Symbol.asyncIterator in value;
}

/** Whether `value` exposes a Web `Promise` `.closed` lifecycle property. */
function closedPromiseOf(value: unknown): Promise<unknown> | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const closed: unknown = Reflect.get(value, "closed");

  return closed instanceof Promise ? closed : undefined;
}

/** Whether `value` is a function, which `end` reads as its callback when it comes first. */
function isWriteCallback(value: unknown): value is WriteCallback {
  return typeof value === "function";
}

/** Whether `value` is a callback of `pipeline` rather than a stream. */
function isCallback(value: unknown): value is StreamCallback {
  return typeof value === "function";
}

/** The part of the stream classes that has a writable side. */
type Sink = Writable | Duplex;

/** A method a subclass defines in Node's way (`_write`, `_writev`, `_final`, `_destroy`), read from the stream at the time it is needed, since the base classes define none of these. */
function subclassHook(
  stream: object,
  name: string,
): ((...args: readonly unknown[]) => unknown) | undefined {
  const method: unknown = Reflect.get(stream, name);

  return typeof method === "function"
    ? (...args: readonly unknown[]): unknown => Reflect.apply(method, stream, args)
    : undefined;
}

/** A stream's destroy hook: the `destroy` option, else a `_destroy` its subclass defines. */
type DestroyHook = (error: Error | null, callback: WriteCallback) => void;

/**
 * Finishes destroying `stream`, which its caller has marked destroyed, as Node does: runs `hook` (the `destroy` option or a subclass's `_destroy`) with the error, and once the hook calls back emits `error` with the error it calls back with, when there is one, then `close`, each in a microtask. Without a hook the error given is the one emitted.
 */
function destroyStream(
  stream: Stream,
  error: Error | undefined,
  hook: DestroyHook | undefined,
): void {
  const done = (reported?: Error | null): void => {
    queueMicrotask(() => {
      if (reported) stream.emit("error", reported);
      stream.emit("close");
    });
  };
  if (hook) hook(error ?? null, done);
  else done(error);
}

/** The destroy hook of `stream`: `option`, else the subclass's `_destroy`. */
function destroyHookOf(stream: Stream, option: DestroyOption | undefined): DestroyHook | undefined {
  if (option !== undefined) {
    return (error, callback) => {
      option.call(stream, error, callback);
    };
  }

  const method = subclassHook(stream, "_destroy");

  return method === undefined
    ? undefined
    : (error, callback): void => {
        method(error, callback);
      };
}

/**
 * The writable behaviour that Writable and Duplex share: a queue of chunks consumed one at a time through the user's `write` function (the `write` option, else a subclass's `_write`, else its `_writev` given one chunk), then a `final` step (the `final` option, else a subclass's `_final`) and the `finish` and `close` events. It is a class both hold, not a mixin, so each stream's type says exactly what it has. It emits on the stream that owns it.
 */
class WritableState {
  writer:
    ((this: Sink, chunk: unknown, encoding: string, callback: WriteCallback) => void) | undefined;

  finalizer: ((this: Sink, callback: () => void) => void) | undefined;

  /** The `writev` option, used only when there is no writer. */
  private readonly batchWriter: WritableOptions["writev"];

  writable = true;

  private owner: Sink;

  private readonly queue: [unknown, WriteCallback | undefined][] = [];

  private busy = false;

  private ending = false;

  private finished = false;

  constructor(owner: Sink, options: Readonly<WritableOptions>) {
    this.owner = owner;
    this.writer = options.write;
    this.batchWriter = options.writev;
    this.finalizer = options.final;
  }

  /** Makes `owner` the stream this state emits on and calls the hooks of, for a stream initialised in Node's older way (`Writable.call(this)`), whose state is built on another object first. */
  rebind(owner: Sink): void {
    this.owner = owner;
  }

  /** Queues a chunk (a string becomes bytes) and starts consuming the queue; always reports that more can be written. */
  write(
    chunk: unknown,
    encoding?: BufferEncoding | WriteCallback,
    callback?: WriteCallback,
  ): boolean {
    const [textEncoding, done] =
      typeof encoding === "function" ? [undefined, encoding] : [encoding, callback];
    this.queue.push([typeof chunk === "string" ? Buffer.from(chunk, textEncoding) : chunk, done]);
    this.drain();

    return true;
  }

  /** Queues a final chunk if one is given, then ends: `finish` follows once the queue is consumed. */
  end(chunk?: unknown, encoding?: BufferEncoding | WriteCallback, callback?: WriteCallback): void {
    let last = chunk;
    let done = callback;
    if (isWriteCallback(chunk)) {
      done = chunk;
      last = undefined;
    }
    if (last !== undefined && last !== null) this.write(last, encoding);
    if (done) this.owner.once("finish", done);
    this.ending = true;
    this.drain();
  }

  /** Consumes the next queued chunk, or finishes when the queue is empty and the stream is ending. */
  private drain(): void {
    if (this.busy) return;
    const item = this.queue.shift();
    if (!item) {
      if (this.ending && !this.finished) {
        this.finished = true;
        const finish = (): void => {
          this.writable = false;
          queueMicrotask(() => {
            this.owner.emit("finish");
            queueMicrotask(() => {
              this.owner.emit("close");
            });
          });
        };
        const final = subclassHook(this.owner, "_final");
        if (this.finalizer) this.finalizer.call(this.owner, finish);
        else if (final) final(finish);
        else finish();
      }

      return;
    }
    this.busy = true;
    const [chunk, callback] = item;
    const next = (error?: Error | null): void => {
      this.busy = false;
      callback?.(error);
      if (error) this.owner.emit("error", error);
      else this.drain();
    };
    if (this.writer) {
      this.writer.call(this.owner, chunk, WRITE_ENCODING, next);

      return;
    }
    const write = subclassHook(this.owner, "_write");
    if (write) {
      write(chunk, WRITE_ENCODING, next);

      return;
    }
    const batch: readonly { chunk: unknown; encoding: string }[] = [
      { chunk, encoding: WRITE_ENCODING },
    ];
    if (this.batchWriter) this.batchWriter.call(this.owner, batch, next);
    else {
      const writev = subclassHook(this.owner, "_writev");
      if (writev) writev(batch, next);
      else next();
    }
  }
}

export class Stream extends EventEmitter {
  static Readable: typeof Readable;

  static Writable: typeof Writable;

  static Duplex: typeof Duplex;

  static Transform: typeof Transform;

  static PassThrough: typeof PassThrough;

  static Stream: typeof Stream;

  static pipeline: typeof pipeline;

  static finished: typeof finished;

  static promises: typeof promises;

  static isDisturbed: typeof isDisturbed;

  static _isArrayBufferView: typeof _isArrayBufferView;

  static _uint8ArrayToBuffer: typeof _uint8ArrayToBuffer;

  /** Writes every `data` chunk to `dest` and ends it on `end`; returns `dest` so calls chain. */
  pipe<T extends WritableDestination>(dest: T): T {
    this.on("data", (chunk: unknown) => dest.write(chunk));
    this.on("end", () => dest.end?.());

    return dest;
  }
}

export class Readable extends Stream {
  /** An object-mode readable that pushes each value `iterable` yields, then ends. An iterable that errors destroys it. */
  static from = (iterable: AsyncIterable<unknown> | Iterable<unknown>): Readable => {
    const readable = new Readable({ objectMode: true });
    void (async () => {
      try {
        for await (const chunk of iterable) readable.push(chunk);
        readable.push(null);
      } catch (error) {
        readable.destroy(error instanceof Error ? error : new Error(String(error)));
      }
    })();

    return readable;
  };

  /** A readable of the chunks a web stream yields, then an end. A web stream that errors destroys it. */
  static fromWeb = (web: Readonly<AsyncIterable<unknown>>): Readable => {
    const readable = new Readable();
    void (async () => {
      try {
        for await (const value of web) {
          readable.push(value instanceof Uint8Array ? toBuffer(value) : value);
        }
        readable.push(null);
      } catch (error) {
        readable.destroy(error instanceof Error ? error : new Error(String(error)));
      }
    })();

    return readable;
  };

  readable = true;

  destroyed = false;

  readableFlowing: boolean | null = null;

  _buf: unknown[] = [];

  _ended = false;

  _flowing: boolean | null = null;

  _enc: BufferEncoding | null = null;

  _scheduled = false;

  _endEmitted = false;

  _reading = false;

  _objectMode: boolean;

  /** The `destroy` option, which `destroy` runs in place of a subclass's `_destroy`. */
  private readonly destroyOption: ReadableOptions["destroy"];

  constructor(options: Readonly<ReadableOptions> = {}) {
    super();
    this._objectMode = Boolean(options.objectMode);
    if (options.read) this._read = options.read;
    this.destroyOption = options.destroy;
  }

  _read(size: number): void;

  _read(): void {
    // A readable made without a `read` option is fed by `push` alone.
  }

  /** Buffers a chunk (`null` ends the stream; a string becomes bytes unless in object mode) and schedules delivery. */
  push(chunk: unknown): boolean {
    if (chunk === null) {
      this._ended = true;
      this._sched();

      return false;
    }
    this._buf.push(typeof chunk === "string" && !this._objectMode ? Buffer.from(chunk) : chunk);
    this._sched();

    return true;
  }

  /** Schedules one delivery in a microtask however many pushes precede it. */
  _sched(): void {
    if (this._scheduled) return;
    this._scheduled = true;
    queueMicrotask(() => {
      this._scheduled = false;
      this._flow();
    });
  }

  /** Whether delivery is on; read afresh because a `data` listener can pause the stream mid-delivery. */
  private flowing(): boolean {
    return this._flowing === true;
  }

  /** Delivers the buffered chunks while flowing, then `end` and `close` once the source has ended, or asks `_read` for more. */
  _flow(): void {
    if (this.destroyed) return;
    if (!this.flowing()) {
      // A stream read through `readable` and `read()` is told when bytes arrive, as Node does, not only once when the listener is added.
      if (this._buf.length > 0 && this.listenerCount("readable") > 0) this.emit("readable");

      return;
    }
    while (this._buf.length > 0 && this.flowing()) {
      const chunk = this._buf.shift();
      this.emit(
        "data",
        this._enc && typeof chunk !== "string" ? toBuffer(chunk).toString(this._enc) : chunk,
      );
    }
    if (this._buf.length > 0) return;
    if (this._ended) {
      if (!this._endEmitted) {
        this._endEmitted = true;
        this.readable = false;
        this.emit("end");
        queueMicrotask(() => {
          this.emit("close");
        });
      }
    } else if (!this._reading) {
      this._reading = true;
      queueMicrotask(() => {
        this._reading = false;
        this._read(READ_SIZE);
      });
    }
  }

  /** Registers a listener; a `data` listener starts the flow unless it was paused, and a `readable` listener is told in a microtask. */
  override on(type: string | symbol, listener: Listener): this {
    super.on(type, listener);
    if (type === "data" && this._flowing !== false) this.resume();
    if (type === "readable")
      queueMicrotask(() => {
        this.emit("readable");
      });

    return this;
  }

  resume(): this {
    this._flowing = true;
    this.readableFlowing = true;
    this._sched();

    return this;
  }

  pause(): this {
    this._flowing = false;
    this.readableFlowing = false;

    return this;
  }

  /** The next buffered chunk, or null; asks `_read` for more when empty, and announces `end` in a microtask after the last chunk of an ended stream. */
  read(): unknown {
    if (this._buf.length === 0 && !this._ended && !this._reading) {
      this._reading = true;
      queueMicrotask(() => {
        this._reading = false;
        this._read(READ_SIZE);
      });
    }
    if (this._buf.length === 0) {
      if (this._ended && !this._endEmitted) {
        this._endEmitted = true;
        queueMicrotask(() => {
          this.emit("end");
        });
      }

      return null;
    }
    const chunk = this._buf.shift();
    if (this._buf.length === 0 && this._ended && !this._endEmitted) {
      this._endEmitted = true;
      queueMicrotask(() => {
        this.emit("end");
      });
    }

    return this._enc && typeof chunk !== "string" && !this._objectMode
      ? toBuffer(chunk).toString(this._enc)
      : chunk;
  }

  setEncoding(encoding: BufferEncoding): this {
    this._enc = encoding;

    return this;
  }

  unpipe(): this {
    return this;
  }

  /** Marks the stream destroyed; in a microtask emits `error` (when given one) then `close`. */
  /** Destroys the stream, running the `destroy` option or a subclass's `_destroy` first (see `destroyStream`). */
  destroy(error?: Error): this {
    if (this.destroyed) return this;
    this.destroyed = true;
    destroyStream(this, error, destroyHookOf(this, this.destroyOption));

    return this;
  }

  /** An iterator over the chunks that ends on `end` or `error`. It leaves its listeners in place when abandoned. */
  [Symbol.asyncIterator](): AsyncIterableIterator<unknown> {
    const queue: unknown[] = [];
    let done = false;
    let wake: (() => void) | undefined;
    const notify = (): void => wake?.();
    this.on("data", (chunk: unknown) => {
      queue.push(chunk);
      notify();
    });
    this.on("end", () => {
      done = true;
      notify();
    });
    this.on("error", () => {
      done = true;
      notify();
    });
    const iterator: AsyncIterableIterator<unknown> = {
      // A woken waiter looks again one microtask later, as an `await` in a loop would.
      next: async () =>
        new Promise<IteratorResult<unknown>>((resolve) => {
          const attempt = (): void => {
            if (queue.length > 0) resolve({ value: queue.shift(), done: false });
            else if (done) resolve({ value: undefined, done: true });
            else
              // One wake per wait: a second would make a settled wait take a chunk and drop it.
              wake = () => {
                wake = undefined;
                queueMicrotask(attempt);
              };
          };
          attempt();
        }),
      return: async () => Promise.resolve({ value: undefined, done: true }),
      [Symbol.asyncIterator]: () => iterator,
    };

    return iterator;
  }
}

export class Writable extends Stream {
  destroyed = false;

  readonly writableState: WritableState;

  /** The `destroy` option, which `destroy` runs in place of a subclass's `_destroy`. */
  private readonly destroyOption: WritableOptions["destroy"];

  constructor(options: Readonly<WritableOptions> = {}) {
    super();
    this.writableState = new WritableState(this, options);
    this.destroyOption = options.destroy;
  }

  get writable(): boolean {
    return this.writableState.writable;
  }

  write(
    chunk: unknown,
    encoding?: BufferEncoding | WriteCallback,
    callback?: WriteCallback,
  ): boolean {
    return this.writableState.write(chunk, encoding, callback);
  }

  end(chunk?: unknown, encoding?: BufferEncoding | WriteCallback, callback?: WriteCallback): this {
    this.writableState.end(chunk, encoding, callback);

    return this;
  }

  cork(): void {
    // Writes are never held back.
  }

  uncork(): void {
    // Writes are never held back.
  }

  setDefaultEncoding(): this {
    return this;
  }

  /** Marks the stream destroyed; in a microtask emits `error` (when given one) then `close`. */
  /** Destroys the stream, running the `destroy` option or a subclass's `_destroy` first (see `destroyStream`). */
  destroy(error?: Error): this {
    if (this.destroyed) return this;
    this.destroyed = true;
    destroyStream(this, error, destroyHookOf(this, this.destroyOption));

    return this;
  }
}

export class Duplex extends Readable {
  readonly writableState: WritableState;

  constructor(options: Readonly<DuplexOptions> = {}) {
    super(options);
    this.writableState = new WritableState(this, options);
  }

  get writable(): boolean {
    return this.writableState.writable;
  }

  write(
    chunk: unknown,
    encoding?: BufferEncoding | WriteCallback,
    callback?: WriteCallback,
  ): boolean {
    return this.writableState.write(chunk, encoding, callback);
  }

  end(chunk?: unknown, encoding?: BufferEncoding | WriteCallback, callback?: WriteCallback): this {
    this.writableState.end(chunk, encoding, callback);

    return this;
  }

  cork(): void {
    // Writes are never held back.
  }

  uncork(): void {
    // Writes are never held back.
  }

  setDefaultEncoding(): this {
    return this;
  }
}

export class Transform extends Duplex {
  /** Set from the `flush` option, or by a subclass: runs once the writable side ends, before the readable side does. */
  _flush: TransformOptions["flush"];

  constructor(options: Readonly<TransformOptions> = {}) {
    super(options);
    if (options.transform) this._transform = options.transform;
    if (options.flush) this._flush = options.flush;
    // The state calls these with the stream that owns it, so they act on that stream even when it was initialised in Node's older way.
    this.writableState.writer = function write(this: Sink, chunk, encoding, next) {
      const owner = transformOf(this);
      owner._transform(chunk, encoding, (error, data) => {
        if (data !== undefined && data !== null) owner.push(data);
        next(error);
      });
    };
    this.writableState.finalizer = function final(this: Sink, finish) {
      const owner = transformOf(this);
      const done = (): void => {
        owner.push(null);
        finish();
      };
      if (owner._flush) {
        owner._flush.call(owner, (_error, data) => {
          if (data !== undefined && data !== null) owner.push(data);
          done();
        });
      } else done();
    };
  }

  /** Passes each chunk through unchanged unless the `transform` option or a subclass replaces it. */
  _transform(chunk: unknown, _encoding: string, callback: TransformCallback): void {
    callback(null, chunk);
  }
}

export class PassThrough extends Transform {}

/** Calls `callback` once, with the error if there was one, on the first of `end`, `finish`, `error`, `close`, or `options.signal` abort; returns a function that detaches the abort listener. */
export function finished(stream: object, callback: StreamCallback): () => void;
export function finished(
  stream: object,
  options: FinishedOptions,
  callback: StreamCallback,
): () => void;
export function finished(
  stream: object,
  optionsOrCallback: FinishedOptions | StreamCallback,
  maybeCallback?: StreamCallback,
): () => void {
  const options = typeof optionsOrCallback === "function" ? undefined : optionsOrCallback;
  const callback = typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback;
  const signal = signalOf(options);
  let called = false;
  let onAbort: (() => void) | undefined;
  const cleanup = (): void => {
    if (signal !== undefined && onAbort !== undefined) {
      signal.removeEventListener("abort", onAbort);
      onAbort = undefined;
    }
  };
  const once = (error?: Error): void => {
    if (!called) {
      called = true;
      cleanup();
      callback?.(error);
    }
  };
  if (signal !== undefined) {
    if (signal.aborted) {
      once(abortErrorOf(signal));

      return cleanup;
    }
    onAbort = () => {
      once(abortErrorOf(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  }
  if (stream instanceof EventEmitter || isEventEmitterLike(stream)) {
    stream.on("end", () => {
      once();
    });
    stream.on("finish", () => {
      once();
    });
    stream.on("error", once);
    stream.on("close", () => {
      once();
    });

    return cleanup;
  }
  const closed = closedPromiseOf(stream);
  if (closed !== undefined) {
    void closed.then(
      () => {
        once();
      },
      (error: unknown) => {
        once(error instanceof Error ? error : new Error(String(error)));
      },
    );

    return cleanup;
  }
  once();

  return cleanup;
}

/** Calls `.destroy(error)` on `target` when it defines a `destroy` method. */
function abortMember(target: object, error?: Error): void {
  const destroy: unknown = Reflect.get(target, "destroy");
  if (typeof destroy === "function") Reflect.apply(destroy, target, [error]);
}

/** A stream-like stage that can pipe into a destination and emit events. */
type PipelineSource = Pick<EventEmitter, "on"> & {
  pipe: <T extends WritableDestination>(dest: T) => T;
};

/** A stream-like writable destination accepted by `pipeline` (including EventEmitter writables such as `fs.WriteStream`). */
type PipelineWritable = Pick<EventEmitter, "on"> & WritableDestination;

/** Any stream or EventEmitter-backed stage handled by `pipeline`. */
export type PipelineMember = Stream | PipelineSource | PipelineWritable;

/** Type guard for an object that can serve as a source or intermediate stage in `pipeline`. */
function isPipeableMember(value: unknown): value is PipelineSource {
  return (
    value instanceof Stream ||
    (isEventEmitterLike(value) && typeof Reflect.get(value, "pipe") === "function")
  );
}

/** Type guard for an object that can receive chunks as a destination in `pipeline`. */
function isWritableMember(value: unknown): value is PipelineWritable {
  return isEventEmitterLike(value) && typeof Reflect.get(value, "write") === "function";
}

/** Normalises variadic or array pipeline arguments into a flat list of candidate streams. */
function unwrapStreamList(items: readonly unknown[]): readonly unknown[] {
  const first = items[0];

  return items.length === 1 && Array.isArray(first) ? Array.from(first) : items;
}

/** Pipes each stream into the next (supporting variadic or array streams plus trailing options/callback), then calls the callback once the last finishes or `signal` aborts. Returns the last stream. */
export function pipeline(...args: readonly unknown[]): PipelineMember {
  const maybeCallback = args.at(-1);
  const hasCallback = isCallback(maybeCallback);
  const callback: StreamCallback = hasCallback ? maybeCallback : () => undefined;
  const withoutCallback = hasCallback ? args.slice(0, -1) : args;
  const maybeOptions = withoutCallback.at(-1);
  const options = isOptionsObject(maybeOptions) ? maybeOptions : undefined;
  const rawItems = options === undefined ? withoutCallback : withoutCallback.slice(0, -1);
  const flatItems = unwrapStreamList(rawItems);
  const lastIndex = flatItems.length - 1;
  const chain = flatItems.map((item, index): PipelineMember => {
    if (index === 0) {
      if (!(item instanceof Stream) && !isPipeableMember(item) && isAsyncIterable(item)) {
        return Readable.from(item);
      }
      if (isPipeableMember(item)) return item;
      throw new TypeError("source stream is not readable");
    }
    if (index < lastIndex) {
      if (isWritableMember(item) && isPipeableMember(item)) return item;
    } else if (isWritableMember(item)) {
      return item;
    }
    throw new TypeError("dest.write is not a function");
  });
  if (chain.length === 0) {
    const empty = new PassThrough();
    callback();

    return empty;
  }
  const signal = signalOf(options);
  let settled = false;
  let failure: Error | null = null;
  const teardown: (() => void)[] = [];
  const finishPipeline = (error?: Error | null): void => {
    if (settled) return;
    settled = true;
    for (const detach of teardown) detach();
    callback(error ?? failure);
  };
  const onMemberError = (error: Error): void => {
    failure ??= error;
    for (const member of chain) abortMember(member);
    finishPipeline(failure);
  };
  for (const member of chain) member.on("error", onMemberError);
  if (signal?.aborted === true) {
    const aborted = abortErrorOf(signal);
    for (const member of chain) abortMember(member, aborted);
    finishPipeline(aborted);

    return chain.at(-1) ?? new PassThrough();
  }
  const tail = chain.reduce((from, to) => {
    if (!isPipeableMember(from) || !isWritableMember(to)) {
      throw new TypeError("dest.write is not a function");
    }

    return from.pipe(to);
  });
  const onAbort = (): void => {
    const aborted = signal === undefined ? undefined : abortErrorOf(signal);
    for (const member of chain) abortMember(member, aborted);
    finishPipeline(aborted);
  };
  if (signal !== undefined) {
    signal.addEventListener("abort", onAbort, { once: true });
    teardown.push(() => {
      signal.removeEventListener("abort", onAbort);
    });
  }
  teardown.push(
    finished(tail, options ?? {}, (error) => {
      finishPipeline(error ?? failure);
    }),
  );

  return tail;
}

/** The promise forms of `pipeline` and `finished`. */
export const promises = {
  pipeline: async (...args: readonly unknown[]): Promise<void> =>
    new Promise((resolve, reject) => {
      pipeline(...args, (error: Error | null | undefined) => {
        if (error) reject(error);
        else resolve();
      });
    }),
  finished: async (stream: object, options?: FinishedOptions): Promise<void> =>
    new Promise((resolve, reject) => {
      finished(stream, options ?? {}, (error) => {
        if (error) reject(error);
        else resolve();
      });
    }),
};

/** Whether a stream was read from: the shim does not track it, so never. */
export const isDisturbed = (): boolean => false;

/** Whether a stream has errored: the shim does not track it, so never. */
export const isErrored = (): boolean => false;

/** Whether `stream` is truthy and has not marked itself unreadable. */
export const isReadable = (stream: unknown): boolean => {
  if (typeof stream !== "object" && typeof stream !== "function") return Boolean(stream);
  if (stream === null) return false;

  return !("readable" in stream) || stream.readable !== false;
};

/** Node's internal check that a value is a typed array or a DataView. */
export const _isArrayBufferView = (value: unknown): boolean => ArrayBuffer.isView(value);

/** Node's internal conversion of a Uint8Array to a Buffer over the same memory. */
export const _uint8ArrayToBuffer = (bytes: Uint8Array): Buffer =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** Accepts an abort signal and returns the stream unchanged: the shim never aborts a stream. */
export const addAbortSignal = <T extends Stream>(signal: AbortSignal, stream: T): T => stream;

/** The transform a writable state's hook was called with, which is always one, since only a transform installs these hooks. */
function transformOf(owner: Sink): Transform {
  if (!(owner instanceof Transform))
    throw new TypeError("a transform's hook ran on another stream");

  return owner;
}

/**
 * The stream class `Class`, callable as Node's are without `new`: on an object that inherits from it, or for Writable a duplex (`Writable.call(this, options)` after `util.inherits`, as follow-redirects does), the call builds an instance, moves its own state onto that object and points its writable state at it; on anything else it returns a new instance, as Node's do. With `new`, or `extends`, it is the class itself.
 */
function callable<C extends new (...args: never[]) => Stream>(Class: C): C {
  return new Proxy(Class, {
    apply(target, self: unknown, args: readonly unknown[]): object | undefined {
      const made: unknown = Reflect.construct(target, args);
      if (!(made instanceof Stream)) throw new TypeError(`${target.name} built no stream`);
      // As Node's Writable does, it also initialises a duplex, which inherits from Readable alone.
      const initialises =
        self instanceof target || (made instanceof Writable && self instanceof Duplex);
      if (!initialises) return made;
      for (const key of Reflect.ownKeys(made)) {
        const descriptor = Reflect.getOwnPropertyDescriptor(made, key);
        if (descriptor !== undefined) Reflect.defineProperty(self, key, descriptor);
      }
      const state: unknown = Reflect.get(self, "writableState");
      if (state instanceof WritableState && (self instanceof Writable || self instanceof Duplex)) {
        state.rebind(self);
      }

      return undefined;
    },
  });
}

Stream.Readable = Readable;
Stream.Writable = Writable;
Stream.Duplex = Duplex;
Stream.Transform = Transform;
Stream.PassThrough = PassThrough;
Stream.Stream = Stream;
Stream.pipeline = pipeline;
Stream.finished = finished;
Stream.promises = promises;
Stream.isDisturbed = isDisturbed;
Stream._isArrayBufferView = _isArrayBufferView;
Stream._uint8ArrayToBuffer = _uint8ArrayToBuffer;

/** The stream classes as the bundle's `require("stream")` gives them: each callable without `new`, as Node's are (see `callable`). The shims themselves construct the classes with `new` and use them directly. */
export const nodeStreams = {
  Stream: callable(Stream),
  Readable: callable(Readable),
  Writable: callable(Writable),
  Duplex: callable(Duplex),
  Transform: callable(Transform),
  PassThrough: callable(PassThrough),
};

export default Stream;
