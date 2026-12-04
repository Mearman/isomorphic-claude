/**
 * A sync remote provider for Node: a worker thread holds the WebSocket and the calling thread blocks in shared memory. The caller must not be what serves the other end of the connection, since it cannot answer while it waits.
 */
import { Worker } from "node:worker_threads";
import { providerError } from "providers-contract/errors.ts";
import { createSyncRemote } from "./bridge.ts";
import type { SyncRemote } from "./bridge.ts";

const DEFAULT_READY_TIMEOUT_MS = 30_000;

/** What to connect to. */
export interface NodeSyncOptions {
  /** The WebSocket URL of the server. */
  url: string;
  /** The token the server was started with. */
  token: string;
  /** The longest one call may wait, in milliseconds. */
  timeoutMs?: number;
}

/** Starts the worker, waits until it has connected and accepted its token, and returns the sync provider. */
export async function startNodeSyncRemote(options: Readonly<NodeSyncOptions>): Promise<SyncRemote> {
  const worker = new Worker(new URL("./node-worker.ts", import.meta.url), {
    workerData: { url: options.url, token: options.token },
  });
  await new Promise<void>((resolve, reject) => {
    const controller = new AbortController();
    const stop = (): void => {
      controller.abort();
    };
    const onMessage = (message: unknown): void => {
      if (
        typeof message === "object" &&
        message !== null &&
        Reflect.get(message, "type") === "ready"
      ) {
        stop();
        resolve();
      }
    };
    const onError = (error: unknown): void => {
      stop();
      reject(error instanceof Error ? error : new Error(String(error)));
    };
    const onExit = (): void => {
      stop();
      reject(providerError("EACCES", "connect"));
    };
    const timer = setTimeout(() => {
      stop();
      void worker.terminate();
      reject(providerError("EIO", "connect"));
    }, DEFAULT_READY_TIMEOUT_MS);
    controller.signal.addEventListener("abort", () => {
      clearTimeout(timer);
      worker.off("message", onMessage);
      worker.off("error", onError);
      worker.off("exit", onExit);
    });
    worker.on("message", onMessage);
    worker.once("error", onError);
    worker.once("exit", onExit);
  });

  return createSyncRemote({
    worker: {
      postMessage: (message) => {
        worker.postMessage(message);
      },
      terminate: async () => {
        await worker.terminate();
      },
    },
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
}
