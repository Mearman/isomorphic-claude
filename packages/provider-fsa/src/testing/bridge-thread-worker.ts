/**
 * Node worker thread helper pairing a fake `FileSystemDirectoryHandle` (`createFsaProvider`) with `provider-remote/bridge-worker` so sync execution tests can run `provider-memory`'s shell, coreutils, and ripgrep against it.
 */
import { parentPort } from "node:worker_threads";
import { runBridgeWorker } from "provider-remote/bridge-worker.ts";
import { createFsaProvider } from "../session.ts";
import { createFakeFsaVolume } from "./fake-fsa.ts";

if (parentPort === null) {
  throw new Error("bridge-thread-worker requires a parentPort");
}

const volume = createFakeFsaVolume({ name: "bridge-workspace" });
volume.writeExternalFile("src/hello.ts", "export const greeting = 'fsa-hello';\n");
volume.writeExternalFile("src/other.ts", "export const count = 42;\n");

const provider = createFsaProvider(volume.handle, { id: "bridge-workspace" });
runBridgeWorker(
  {
    postMessage: (message) => {
      parentPort?.postMessage(message);
    },
    onMessage: (listener) => {
      parentPort?.on("message", listener);
    },
  },
  provider,
);
parentPort.postMessage({ type: "ready" });
