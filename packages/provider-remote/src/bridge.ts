/**
 * The blocking side of the bridge: a sync provider whose every call posts a request to a worker and waits, in shared memory, for the answer. The worker holds the connection, so the call is synchronous for the code that makes it and asynchronous underneath.
 */
import { providerError } from "providers-contract/errors.ts";
import { capabilities } from "providers-contract/operations.ts";
import type { CapabilityName } from "providers-contract/operations.ts";
import { encodeRequest, resultOf } from "providers-contract/protocol.ts";
import type { SyncCapability, SyncProvider } from "providers-contract/provider.ts";
import { CHUNK, CHUNK_BYTES, IDLE, LAST, LENGTH, PENDING, STATE } from "./bridge-protocol.ts";

const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const DEFAULT_TIMEOUT_MINUTES = 5;
const DEFAULT_TIMEOUT_MS = DEFAULT_TIMEOUT_MINUTES * SECONDS_PER_MINUTE * MS_PER_SECOND;

/** What of a worker the blocking side uses. */
export interface BridgeWorker {
  postMessage: (message: unknown) => void;
  /** Ends the worker. */
  terminate: () => Promise<void> | void;
}

/** What a sync remote provider needs. */
export interface BridgeOptions {
  worker: BridgeWorker;
  /** The longest a call may wait for its answer, in milliseconds. Default five minutes. */
  timeoutMs?: number;
}

/** A sync provider and the means to end it. */
export interface SyncRemote {
  readonly provider: SyncProvider;
  close: () => Promise<void>;
}

/** The operation names of a capability. */
function operationsOf(cap: CapabilityName): string[] {
  return Object.keys(capabilities[cap]);
}

/** Whether `table` has a function for each operation of `cap`. */
function isCapability<C extends CapabilityName>(
  table: Readonly<Record<string, unknown>>,
  cap: C,
): table is SyncCapability<C> {
  return operationsOf(cap).every((name) => typeof table[name] === "function");
}

/** Creates the shared memory, tells the worker about it and returns a function that makes a call, named by `operation` for the error of one that is never answered, and blocks for its answer. */
function createCaller(
  options: Readonly<BridgeOptions>,
): (text: string, operation: string) => string {
  const control = new Int32Array(new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT));
  const data = new Uint8Array(new SharedArrayBuffer(CHUNK_BYTES));
  options.worker.postMessage({ type: "init", control: control.buffer, data: data.buffer });
  const timeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return (text, operation) => {
    const parts: Uint8Array[] = [];
    Atomics.store(control, STATE, PENDING);
    options.worker.postMessage({ type: "call", text });
    for (;;) {
      if (Atomics.wait(control, STATE, PENDING, timeout) === "timed-out") {
        Atomics.store(control, STATE, IDLE);
        throw providerError("EIO", `bridge ${operation}`);
      }
      const state = Atomics.load(control, STATE);
      parts.push(data.slice(0, Atomics.load(control, LENGTH)));
      if (state === LAST) break;
      if (state === CHUNK) {
        Atomics.store(control, STATE, PENDING);
        Atomics.notify(control, STATE);
      }
    }
    Atomics.store(control, STATE, IDLE);
    const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let offset = 0;
    for (const part of parts) {
      bytes.set(part, offset);
      offset += part.length;
    }

    return new TextDecoder().decode(bytes);
  };
}

/** A sync provider whose calls run on the provider the worker holds. */
export function createSyncRemote(options: Readonly<BridgeOptions>): SyncRemote {
  const call = createCaller(options);
  let counter = 0;
  const capability = <C extends CapabilityName>(cap: C): SyncCapability<C> => {
    const table = Object.fromEntries(
      operationsOf(cap).map((op) => [
        op,
        (request: unknown): unknown => {
          const id = counter++;
          const reply: unknown = JSON.parse(
            call(JSON.stringify(encodeRequest(id, cap, op, request)), `${cap}.${op}`),
          );
          const schemas: Record<string, { response: { parse: (value: unknown) => unknown } }> =
            capabilities[cap];
          const schema = schemas[op];
          if (schema === undefined) throw providerError("ENOSYS", `${cap}.${op}`);

          return schema.response.parse(resultOf(reply).result);
        },
      ]),
    );
    if (!isCapability(table, cap)) throw providerError("ENOSYS", cap);

    return table;
  };

  return {
    provider: {
      fs: capability("fs"),
      exec: capability("exec"),
      process: capability("process"),
      net: capability("net"),
    },
    close: async () => {
      await options.worker.terminate();
    },
  };
}
