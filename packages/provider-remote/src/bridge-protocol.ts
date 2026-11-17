/**
 * The layout of the memory a blocked caller and its worker share. The caller sets `PENDING` and posts a request; the worker answers in chunks: it writes a chunk into the data buffer, sets `CHUNK` (or `LAST` for the final one) and notifies, then waits for the caller to take it. The caller waits with `Atomics.wait`, which a browser allows only off the main thread: in a page, the code that calls the shims must itself run in a worker.
 */

const BYTES_PER_KIBIBYTE = 1024;

/** Index of the state word in the control array. */
export const STATE = 0;
/** Index of the length of the chunk in the data buffer. */
export const LENGTH = 1;

/** Nothing in flight. */
export const IDLE = 0;
/** A request was posted and the answer is awaited. */
export const PENDING = 1;
/** The worker wrote a chunk and more follow. */
export const CHUNK = 2;
/** The worker wrote the last chunk. */
export const LAST = 3;

/** Size of the data buffer: the most one chunk carries. */
export const CHUNK_BYTES = BYTES_PER_KIBIBYTE * BYTES_PER_KIBIBYTE;

/** The message a caller posts once, with the memory it shares. */
export interface InitMessage {
  readonly type: "init";
  readonly control: SharedArrayBuffer;
  readonly data: SharedArrayBuffer;
}

/** The message a caller posts for each call: the request as JSON text. */
export interface CallMessage {
  readonly type: "call";
  readonly text: string;
}

/** Whether a received value is an init message. */
export function isInit(value: unknown): value is InitMessage {
  return (
    typeof value === "object" &&
    value !== null &&
    Reflect.get(value, "type") === "init" &&
    Reflect.get(value, "control") instanceof SharedArrayBuffer &&
    Reflect.get(value, "data") instanceof SharedArrayBuffer
  );
}

/** Whether a received value is a call message. */
export function isCall(value: unknown): value is CallMessage {
  return (
    typeof value === "object" &&
    value !== null &&
    Reflect.get(value, "type") === "call" &&
    typeof Reflect.get(value, "text") === "string"
  );
}
