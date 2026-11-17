/**
 * The worker end of the bridge: it takes each call a blocked caller posts, runs it on an async provider and hands the response back through shared memory. It runs in a worker (a Web Worker or a Node worker thread), where waiting is allowed.
 */
import { dispatch } from "providers-contract/protocol.ts";
import type { AsyncProvider } from "providers-contract/provider.ts";
import { CHUNK, CHUNK_BYTES, LAST, LENGTH, STATE, isCall, isInit } from "./bridge-protocol.ts";

/** What of a message port the worker end uses. */
export interface WorkerPort {
  postMessage: (message: unknown) => void;
  onMessage: (listener: (message: unknown) => void) => void;
}

/** Writes `text` into the shared memory in chunks, waiting for the caller to take each one. */
function reply(control: Int32Array, data: Uint8Array, text: string): void {
  const bytes = new TextEncoder().encode(text);
  let offset = 0;
  do {
    const size = Math.min(CHUNK_BYTES, bytes.length - offset);
    data.set(bytes.subarray(offset, offset + size), 0);
    offset += size;
    const last = offset >= bytes.length;
    Atomics.store(control, LENGTH, size);
    Atomics.store(control, STATE, last ? LAST : CHUNK);
    Atomics.notify(control, STATE);
    if (!last) Atomics.wait(control, STATE, CHUNK);
  } while (offset < bytes.length);
}

/** Serves the calls that arrive on `port` with `provider`. */
export function runBridgeWorker(port: Readonly<WorkerPort>, provider: AsyncProvider): void {
  let control: Int32Array | undefined;
  let data: Uint8Array | undefined;
  port.onMessage((message) => {
    if (isInit(message)) {
      control = new Int32Array(message.control);
      data = new Uint8Array(message.data);

      return;
    }
    if (!isCall(message) || control === undefined || data === undefined) return;
    const target = { control, data };
    void dispatch(provider, JSON.parse(message.text)).then((response) => {
      reply(target.control, target.data, JSON.stringify(response));
    });
  });
}
