/**
 * A small Node `stream`: Readable, Writable, Duplex, Transform and PassThrough with the event behaviour the CLI and the shimmed child processes rely on (data, end, finish, close, error, pipe, async iteration). Written in place of a polyfill because the npm ones initialise circularly under a single-file bundle.
 */
import { Buffer } from "buffer";
import EventEmitter from "./events.ts";
import type { Listener } from "./events.ts";

/** The size a `_read` call is asked for, as in Node's default high-water mark. */
const READ_SIZE = 16_384;

/** The encoding a write reports to the user's `write` function: chunks are always handed over as bytes. */
const WRITE_ENCODING = "buffer";

/** What `Buffer.from` can turn into bytes. */
type BufferSource = string | ArrayBuffer | Uint8Array | readonly number[];

/** Whether `value` is an array of numbers, which `Buffer.from` reads as byte values. */
function isNumberArray(value: unknown): value is readonly number[] {
  return Array.isArray(value) && value.every((item) => typeof item === "number");
}

/** Whether `value` is something `Buffer.from` accepts. */
function isBufferSource(value: unknown): value is BufferSource {
  return (
    typeof value === "string" ||
    value instanceof ArrayBuffer ||
    value instanceof Uint8Array ||
    isNumberArray(value)
  );
}

/** The bytes of a chunk, as `Buffer.from` reads it; anything it cannot read is refused with Node's error. */
function toBuffer(chunk: unknown): Buffer {
  if (!isBufferSource(chunk)) {
    throw new TypeError(
      "The first argument must be of type string or an instance of Buffer, ArrayBuffer, or Array or an Array-like Object.",
    );
  }

  if (typeof chunk === "string") return Buffer.from(chunk);
  if (chunk instanceof ArrayBuffer) return Buffer.from(chunk);
  if (chunk instanceof Uint8Array) return Buffer.from(chunk);

  return Buffer.from(chunk);
}

/** The callback of a write: called with an error when the write failed. */
export type WriteCallback = (error?: Error | null) => void;

/** The callback of a transform: called with an error, or with the data to push. */
export type TransformCallback = (error?: Error | null, data?: unknown) => void;

/** The part of a writable that `pipe` needs: a place to write chunks and, optionally, to end. */
export interface WritableDestination {
  write: (chunk: unknown) => unknown;
  end?: () => unknown;
}

/** Options of a Readable: its source of chunks and its mode. */
export interface ReadableOptions {
  objectMode?: boolean;
  read?: (this: Readable | Duplex, size: number) => void;
  destroy?: (this: Readable | Duplex, error: Error | null, callback: WriteCallback) => void;
}

/** Options of a Writable: how a chunk is consumed and what runs before `finish`. */
export interface WritableOptions {
  write?: (
    this: Writable | Duplex,
    chunk: unknown,
    encoding: string,
    callback: WriteCallback,
  ) => void;
  final?: (this: Writable | Duplex, callback: () => void) => void;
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

/** Options of `finished`, accepted and unused: the shim has no options to apply. */
export type FinishedOptions = Record<string, unknown>;

/** Whether `value` is a function, which `end` reads as its callback when it comes first. */
function isWriteCallback(value: unknown): value is WriteCallback {
  return typeof value === "function";
}

/** Whether `value` is a callback of `pipeline` rather than a stream. */
function isCallback(value: Stream | StreamCallback | undefined): value is StreamCallback {
  return typeof value === "function";
}

/** Whether `value` has what `pipe` needs from a destination. */
function isDestination(value: Stream): value is Stream & WritableDestination {
  return "write" in value && typeof value.write === "function";
}

/** The part of the stream classes that has a writable side. */
type Sink = Writable | Duplex;

/**
 * The writable behaviour that Writable and Duplex share: a queue of chunks consumed one at a time through the user's `write` function, then a `final` step and the `finish` and `close` events. It is a class both hold, not a mixin, so each stream's type says exactly what it has. It emits on the stream that owns it.
 */
class WritableState {
  writer:
    ((this: Sink, chunk: unknown, encoding: string, callback: WriteCallback) => void) | undefined;

  finalizer: ((this: Sink, callback: () => void) => void) | undefined;

  writable = true;

  private readonly owner: Sink;

  private readonly queue: [unknown, WriteCallback | undefined][] = [];

  private busy = false;

  private ending = false;

  private finished = false;

  constructor(owner: Sink, options: Readonly<WritableOptions>) {
    this.owner = owner;
    this.writer = options.write;
    this.finalizer = options.final;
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
        if (this.finalizer) this.finalizer.call(this.owner, finish);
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
    if (this.writer) this.writer.call(this.owner, chunk, WRITE_ENCODING, next);
    else next();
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
  /** An object-mode readable that pushes each value `iterable` yields, then ends. */
  static from = (iterable: AsyncIterable<unknown> | Iterable<unknown>): Readable => {
    const readable = new Readable({ objectMode: true });
    void (async () => {
      for await (const chunk of iterable) readable.push(chunk);
      readable.push(null);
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

  /** Accepted from the options and kept, but never called: the shim's `destroy` does not run it. */
  _destroy: ReadableOptions["destroy"];

  constructor(options: Readonly<ReadableOptions> = {}) {
    super();
    this._objectMode = Boolean(options.objectMode);
    if (options.read) this._read = options.read;
    if (options.destroy) this._destroy = options.destroy;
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
    if (this.destroyed || !this.flowing()) return;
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

    return chunk;
  }

  setEncoding(encoding: BufferEncoding): this {
    this._enc = encoding;

    return this;
  }

  unpipe(): this {
    return this;
  }

  /** Marks the stream destroyed; in a microtask emits `error` (when given one) then `close`. */
  destroy(error?: Error): this {
    if (this.destroyed) return this;
    this.destroyed = true;
    queueMicrotask(() => {
      if (error) this.emit("error", error);
      this.emit("close");
    });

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

  constructor(options: Readonly<WritableOptions> = {}) {
    super();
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

  /** Marks the stream destroyed; in a microtask emits `error` (when given one) then `close`. */
  destroy(error?: Error): this {
    if (this.destroyed) return this;
    this.destroyed = true;
    queueMicrotask(() => {
      if (error) this.emit("error", error);
      this.emit("close");
    });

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
    this.writableState.writer = (chunk, encoding, next) => {
      this._transform(chunk, encoding, (error, data) => {
        if (data !== undefined && data !== null) this.push(data);
        next(error);
      });
    };
    this.writableState.finalizer = (finish) => {
      const done = (): void => {
        this.push(null);
        finish();
      };
      if (this._flush) {
        this._flush.call(this, (_error, data) => {
          if (data !== undefined && data !== null) this.push(data);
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

/** Calls `callback` once, with the error if there was one, on the first of `end`, `finish`, `error` or `close`; returns a function that does nothing, as no listener is ever removed. */
export function finished(stream: EventEmitter, callback: StreamCallback): () => void;
export function finished(
  stream: EventEmitter,
  options: FinishedOptions,
  callback: StreamCallback,
): () => void;
export function finished(
  stream: EventEmitter,
  optionsOrCallback: FinishedOptions | StreamCallback,
  maybeCallback?: StreamCallback,
): () => void {
  const callback = typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback;
  let called = false;
  const once = (error?: Error): void => {
    if (!called) {
      called = true;
      callback?.(error);
    }
  };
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

  return () => undefined;
}

/** Pipes each stream into the next, then calls the trailing callback (when given) once the last finishes, with the last error any earlier stream emitted. Returns the last stream. */
export function pipeline(...streams: readonly (Stream | StreamCallback)[]): Stream {
  const last = streams.at(-1);
  const callback: StreamCallback = isCallback(last) ? last : () => undefined;
  const chain = streams.filter((item): item is Stream => !isCallback(item));
  let failure: Error | null = null;
  const tail = chain.reduce((from, to) => {
    from.on("error", (error: Error) => {
      failure = error;
    });
    if (!isDestination(to)) throw new TypeError("dest.write is not a function");

    return from.pipe(to);
  });
  finished(tail, (error) => {
    callback(error ?? failure);
  });

  return tail;
}

/** The promise forms of `pipeline` and `finished`. */
export const promises = {
  pipeline: async (...streams: readonly Stream[]): Promise<void> =>
    new Promise((resolve, reject) => {
      pipeline(...streams, (error) => {
        if (error) reject(error);
        else resolve();
      });
    }),
  finished: async (stream: EventEmitter): Promise<void> =>
    new Promise((resolve, reject) => {
      finished(stream, (error) => {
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

export default Stream;
