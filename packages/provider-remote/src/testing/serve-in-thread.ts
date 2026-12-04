/**
 * Starts `server-worker.ts` and resolves with the port it listens on, a way to reset its underlying provider between tests, and a way to stop it cleanly.
 */
import { Worker } from "node:worker_threads";
import { z } from "zod";

const startedSchema = z.object({ type: z.literal("started"), port: z.number(), root: z.string() });
const resetSchema = z.object({ type: z.literal("reset"), root: z.string() });

/** A server running in a worker thread. */
export interface ThreadServer {
  readonly port: number;
  /** The directory the provider's tests may use: absolute and existing in the provider's own file system. */
  readonly root: string;
  /** Replaces the server's underlying provider with a fresh instance and returns its new empty root directory. */
  reset: () => Promise<string>;
  /** Stops the WebSocket server cleanly, disposes the provider, and awaits worker exit. */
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
    const onError = (error: Error): void => {
      worker.off("message", onMessage);
      reject(error);
    };
    function onMessage(message: unknown): void {
      const parsed = startedSchema.safeParse(message);
      if (!parsed.success) return;
      worker.off("message", onMessage);
      worker.off("error", onError);
      resolve({ port: parsed.data.port, root: parsed.data.root });
    }
    worker.on("message", onMessage);
    worker.once("error", onError);
  });
  let stopped = false;

  return {
    ...started,
    reset: async () =>
      new Promise<string>((resolve, reject) => {
        const onError = (error: Error): void => {
          worker.off("message", onMessage);
          reject(error);
        };
        function onMessage(message: unknown): void {
          const parsed = resetSchema.safeParse(message);
          if (!parsed.success) return;
          worker.off("message", onMessage);
          worker.off("error", onError);
          resolve(parsed.data.root);
        }
        worker.on("message", onMessage);
        worker.once("error", onError);
        worker.postMessage("reset");
      }),
    stop: async () => {
      if (stopped) return;
      stopped = true;
      const exited = new Promise<void>((resolve) => {
        worker.once("exit", () => {
          resolve();
        });
      });
      worker.postMessage("stop");
      await exited;
    },
  };
}
