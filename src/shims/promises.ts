/**
 * The promise-based and web-stream sub-modules of Node's stream, timers and util: `stream/promises`, `timers/promises`, `stream/web`, `stream/consumers` and `util/types`. Libraries such as execa import these to wait on child processes.
 */
import { Buffer } from "buffer";
import { toBuffer } from "./bytes.ts";
import { promises } from "./stream.ts";
import util from "./util.ts";

/** Resolves after `ms` milliseconds of the page's timer. */
const sleep = async (ms: number): Promise<void> =>
  new Promise((resolve) => {
    globalThis.setTimeout(resolve, ms);
  });

/** `stream/promises`: `pipeline` and `finished` as promises. */
export const streamPromises = {
  pipeline: promises.pipeline,
  finished: promises.finished,
};

/** `timers/promises`: timers as promises. */
export const timersPromises = {
  setTimeout: async <T>(ms: number, value?: T): Promise<T | undefined> => {
    await sleep(ms);

    return value;
  },
  setImmediate: async <T>(value?: T): Promise<T | undefined> => {
    await sleep(0);

    return value;
  },
  /** An endless iterator that yields `value` every `ms` milliseconds. */
  setInterval: <T>(ms: number, value?: T): AsyncIterableIterator<T | undefined> => {
    const iterator: AsyncIterableIterator<T | undefined> = {
      next: async () => sleep(ms).then(() => ({ value, done: false })),
      return: async () => Promise.resolve({ value: undefined, done: true }),
      [Symbol.asyncIterator]: () => iterator,
    };

    return iterator;
  },
  scheduler: { wait: sleep, yield: async (): Promise<void> => sleep(0) },
};

/** `stream/web`: the platform's web streams. */
export const streamWeb = {
  ReadableStream: globalThis.ReadableStream,
  WritableStream: globalThis.WritableStream,
  TransformStream: globalThis.TransformStream,
  TextDecoderStream: globalThis.TextDecoderStream,
  TextEncoderStream: globalThis.TextEncoderStream,
  CompressionStream: globalThis.CompressionStream,
  DecompressionStream: globalThis.DecompressionStream,
  ByteLengthQueuingStrategy: globalThis.ByteLengthQueuingStrategy,
  CountQueuingStrategy: globalThis.CountQueuingStrategy,
};

/** Every chunk of `source` as bytes. */
const chunks = async (source: AsyncIterable<unknown> | Iterable<unknown>): Promise<Buffer[]> => {
  const collected: Buffer[] = [];
  for await (const chunk of source) collected.push(toBuffer(chunk));

  return collected;
};

const consumeBuffer = async (source: AsyncIterable<unknown> | Iterable<unknown>): Promise<Buffer> =>
  Buffer.concat(await chunks(source));

const consumeText = async (source: AsyncIterable<unknown> | Iterable<unknown>): Promise<string> =>
  (await consumeBuffer(source)).toString("utf8");

/** `JSON.parse` with the result typed as what it is: unknown until validated. */
const parseJson = (text: string): unknown => {
  const parsed: unknown = JSON.parse(text);

  return parsed;
};

/** `stream/consumers`: reads a whole stream as one value. */
export const streamConsumers = {
  buffer: consumeBuffer,
  text: consumeText,
  json: async (source: AsyncIterable<unknown> | Iterable<unknown>): Promise<unknown> =>
    parseJson(await consumeText(source)),
  arrayBuffer: async (source: AsyncIterable<unknown> | Iterable<unknown>): Promise<ArrayBuffer> => {
    const bytes = await consumeBuffer(source);

    const copy = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(copy).set(bytes);

    return copy;
  },
  blob: async (source: AsyncIterable<unknown> | Iterable<unknown>): Promise<Blob> =>
    new Blob((await chunks(source)).map((chunk) => new Uint8Array(chunk))),
};

/** `util/types`: the type checks of the util shim. */
export const utilTypes = util.types;
