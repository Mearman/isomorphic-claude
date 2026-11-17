/**
 * The worker thread of the bridge in Node: it connects to the server named in its `workerData`, then serves the calls the thread that started it posts. Started by `node-sync.ts`.
 */
import { parentPort, workerData } from "node:worker_threads";
import type { MessagePort } from "node:worker_threads";
import { z } from "zod";
import { runBridgeWorker } from "./bridge-worker.ts";
import { createRemoteProvider } from "./client.ts";
import { connect } from "./websocket-transport.ts";

const settings = z.object({ url: z.string(), token: z.string() }).parse(workerData);

/** The port to the thread that started this one. */
function startingThread(): MessagePort {
  if (parentPort === null) throw new Error("node-worker.ts runs as a worker thread");

  return parentPort;
}

const port = startingThread();

const transport = await connect(settings.url, { token: settings.token });
runBridgeWorker(
  {
    postMessage: (message) => {
      port.postMessage(message);
    },
    onMessage: (listener) => {
      port.on("message", listener);
    },
  },
  createRemoteProvider(transport),
);
port.postMessage({ type: "ready" });
