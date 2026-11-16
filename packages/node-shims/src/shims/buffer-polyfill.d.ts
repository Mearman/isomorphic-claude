import type { Buffer } from "buffer/";

/** The exports of the npm `buffer` polyfill that its own typings leave out. */
declare module "buffer/" {
  /** Node's deprecated unsafe buffer constructor, which the polyfill still exports. */
  export function SlowBuffer(length: number): Buffer;
  /** The largest length of a buffer the polyfill allows. */
  export const kMaxLength: number;
  /** How many bytes of a buffer the polyfill's `inspect` shows. */
  export const INSPECT_MAX_BYTES: number;
}
