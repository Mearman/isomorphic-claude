/**
 * The thread that holds the session's `provider-idb` connection and answers the process thread's blocking calls on a port (the worker end of the bridge in `provider-remote`).
 */
import { runBridgeWorker } from "provider-remote/bridge-worker.ts";
import { openSession } from "provider-idb/session.ts";
import { describeError } from "./dump.ts";
import { serveSchema } from "./session-protocol.ts";

const FAILURE_LIMIT = 600;

self.addEventListener(
  "message",
  (event) => {
    const request = serveSchema.parse(event.data);
    const { port } = request;
    // The calls the process thread posts meanwhile wait on the port until the handler below is set, so none is lost.
    openSession(request.session, {
      host: { env: request.env, cwd: request.cwd, cpuCount: request.cpuCount },
    }).then(
      (provider) => {
        runBridgeWorker(
          {
            postMessage: (message) => {
              port.postMessage(message);
            },
            onMessage: (listener) => {
              port.addEventListener("message", (incoming) => {
                listener(incoming.data);
              });
              port.start();
            },
          },
          provider,
        );
      },
      (error: unknown) => {
        self.postMessage({
          type: "serve-failed",
          message: describeError(error, FAILURE_LIMIT),
        });
      },
    );
  },
  { once: true },
);
