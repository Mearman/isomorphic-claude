/**
 * Starts `server-worker.ts` and resolves with the port it listens on and a way to stop it.
 */
import { Worker } from "node:worker_threads";
import { z } from "zod";

/** A server running in a worker thread. */
export interface ThreadServer {
  readonly port: number;
  stop: () => Promise<void>;
}

/** Starts a server for a memory provider in its own thread. */
export async function serveInThread(token: string): Promise<ThreadServer> {
  const worker = new Worker(new URL("./server-worker.ts", import.meta.url), {
    workerData: { token },
  });
  const port = await new Promise<number>((resolve, reject) => {
    worker.once("message", (message: unknown) => {
      resolve(z.object({ port: z.number() }).parse(message).port);
    });
    worker.once("error", reject);
  });

  return {
    port,
    stop: async () => {
      await worker.terminate();
    },
  };
}
