/**
 * The thread that holds the process's provider and answers the process thread's blocking calls on a port (the worker end of the bridge in `provider-remote`): a session's `provider-idb` connection, or the WebSocket to a sandbox agent.
 */
import type { AsyncProvider } from "providers-contract/provider.ts";
import { createIsobox } from "isobox/isobox.ts";
import { runBridgeWorker } from "provider-remote/bridge-worker.ts";
import { heldLocations } from "../host/held.ts";
import { describeError } from "./dump.ts";
import { withHeldFiles } from "./held-files.ts";
import { serveSchema, type Serve } from "./session-protocol.ts";

const FAILURE_LIMIT = 600;

/** The provider a serve request names: the session's files, or a client of the sandbox agent, connected once the agent has accepted the token. */
async function machineFor(request: Readonly<Serve>): Promise<AsyncProvider> {
  if (request.type === "serve-machine") {
    return (
      await createIsobox({
        runtime: {
          kind: "remote",
          url: request.machine.url,
          token: request.machine.token,
        },
      })
    ).provider;
  }
  const host = { env: request.env, cwd: request.cwd, cpuCount: request.cpuCount };

  if (request.storage === "opfs") {
    return (
      await createIsobox({
        storage: { kind: "opfs", sessionId: request.session, host },
      })
    ).provider;
  }
  if (request.storage === "fsa") {
    return (
      await createIsobox({
        storage: {
          kind: "fsa",
          sessionId: request.session,
          localId: request.localId ?? request.session,
          stored: true,
          mountPath: request.cwd,
          baseStorage: "idb",
          host,
        },
      })
    ).provider;
  }

  return (
    await createIsobox({
      storage: { kind: "idb", sessionId: request.session, host },
    })
  ).provider;
}

/** The provider the process runs on: the machine the request names, with the credentials the page holds in memory beside its files. */
async function providerFor(request: Readonly<Serve>): Promise<AsyncProvider> {
  const machine = await machineFor(request);
  const { homedir } = await machine.process.info({});

  return withHeldFiles(machine, heldLocations(request.heldEnv, homedir), request.held);
}

self.addEventListener(
  "message",
  (event) => {
    const request = serveSchema.parse(event.data);
    const { port } = request;
    // The calls the process thread posts meanwhile wait on the port until the handler below is set, so none is lost.
    providerFor(request).then(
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
