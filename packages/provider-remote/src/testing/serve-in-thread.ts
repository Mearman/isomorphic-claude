/**
 * Starts `server-worker.ts` and resolves with the port it listens on and a way to stop it.
 */
import { Worker } from "node:worker_threads";
import { z } from "zod";

/** A server running in a worker thread. */
export interface ThreadServer {
  readonly port: number;
  /** The directory the provider's tests may use: absolute and existing in the provider's own file system. */
  readonly root: string;
  /** Ends the thread; a node backend first ends its processes and removes its directory. */
  stop: () => Promise<void>;
}

/** Starts a server in its own thread, for a memory provider or for a node provider over a directory of its own. */
export async function serveInThread(
  token: string,
  backend: "memory" | "node" = "memory",
): Promise<ThreadServer> {
  const worker = new Worker(new URL("./server-worker.ts", import.meta.url), {
    workerData: { token, backend },
  });
  const started = await new Promise<{ port: number; root: string }>((resolve, reject) => {
    worker.once("message", (message: unknown) => {
      resolve(z.object({ port: z.number(), root: z.string() }).parse(message));
    });
    worker.once("error", reject);
  });

  return {
    ...started,
    stop: async () => {
      if (backend === "node") {
        const exited = new Promise<void>((resolve) => {
          worker.once("exit", () => {
            resolve();
          });
        });
        worker.postMessage("stop");
        await exited;

        return;
      }
      await worker.terminate();
    },
  };
}
