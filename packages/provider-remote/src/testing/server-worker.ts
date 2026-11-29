/**
 * A server in its own thread, for tests of the blocking bridge: the thread that blocks cannot answer its own requests. It serves a memory provider, or a node provider over a directory of its own with programs allowed, and reports its port and the directory the provider's tests may use.
 */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { z } from "zod";
import { createNodeProvider } from "provider-node/node-provider.ts";
import { createMemoryProvider } from "provider-memory/memory-provider.ts";
import { serve } from "../server.ts";

const settings = z
  .object({ token: z.string(), backend: z.enum(["memory", "node"]) })
  .parse(workerData);
const MEMORY_ROOT = "/conformance";

if (settings.backend === "memory") {
  const memory = createMemoryProvider();
  memory.fs.mkdir({ path: MEMORY_ROOT, recursive: true });
  const running = await serve({ provider: memory.async, token: settings.token, port: 0 });
  parentPort?.postMessage({ port: running.port, root: MEMORY_ROOT });
} else {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "remote-node-")));
  const node = createNodeProvider({ root, allowExec: true, allowNetwork: true });
  const running = await serve({
    provider: node.async,
    token: settings.token,
    port: 0,
    onClientClose: node.endConnection,
  });
  parentPort?.postMessage({ port: running.port, root });
  parentPort?.on("message", () => {
    node.endConnection();
    rmSync(root, { recursive: true, force: true });
    process.exit(0);
  });
}
