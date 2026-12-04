/**
 * A server in its own thread, for tests of the blocking bridge: the thread that blocks cannot answer its own requests. It serves a memory provider, or a node provider over a directory of its own with programs allowed, reports its port and root directory, and supports resetting the underlying provider between tests as well as a clean stop.
 */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { z } from "zod";
import { capabilities } from "providers-contract/operations.ts";
import type { CapabilityName } from "providers-contract/operations.ts";
import type { AsyncCapability, AsyncProvider } from "providers-contract/provider.ts";
import { createNodeProvider } from "provider-node/node-provider.ts";
import { createMemoryProvider } from "provider-memory/memory-provider.ts";
import { serve } from "../server.ts";

const settings = z
  .object({ token: z.string(), backend: z.enum(["memory", "node"]) })
  .parse(workerData);
const MEMORY_ROOT = "/conformance";

interface BackendInstance {
  readonly provider: AsyncProvider;
  readonly root: string;
  readonly endConnection: () => void;
  readonly dispose: () => void;
}

/** Creates a fresh isolated provider instance for the configured backend. */
function createBackend(): BackendInstance {
  if (settings.backend === "memory") {
    const memory = createMemoryProvider();
    memory.fs.mkdir({ path: MEMORY_ROOT, recursive: true });

    return {
      provider: memory.async,
      root: MEMORY_ROOT,
      endConnection: () => undefined,
      dispose: () => undefined,
    };
  }
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "remote-node-")));
  const node = createNodeProvider({ root, allowExec: true, allowNetwork: true });

  return {
    provider: node.async,
    root,
    endConnection: node.endConnection,
    dispose: () => {
      node.endConnection();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** A capability whose calls delegate to whichever backend instance is currently active. */
function forwardingCapability<C extends CapabilityName>(
  cap: C,
  current: () => AsyncProvider,
): AsyncCapability<C> {
  const operations = Object.keys(capabilities[cap]);
  const table = Object.fromEntries(
    operations.map((op) => [
      op,
      async (request: unknown): Promise<unknown> => {
        const target = current()[cap];
        const method: unknown = Reflect.get(target, op);
        if (typeof method !== "function") throw new Error(`missing ${cap}.${op}`);

        return Promise.resolve(Reflect.apply(method, target, [request]));
      },
    ]),
  );
  const matches = (value: Readonly<Record<string, unknown>>): value is AsyncCapability<C> =>
    operations.every((name) => typeof value[name] === "function");
  if (!matches(table)) throw new Error(`incomplete capability ${cap}`);

  return table;
}

let active = createBackend();
const forwarded: AsyncProvider = {
  fs: forwardingCapability("fs", () => active.provider),
  exec: forwardingCapability("exec", () => active.provider),
  process: forwardingCapability("process", () => active.provider),
  net: forwardingCapability("net", () => active.provider),
};

const running = await serve({
  provider: forwarded,
  token: settings.token,
  port: 0,
  onClientClose: () => {
    active.endConnection();
  },
});

parentPort?.postMessage({ type: "started", port: running.port, root: active.root });
parentPort?.on("message", (command: unknown) => {
  if (command === "reset") {
    active.dispose();
    active = createBackend();
    parentPort?.postMessage({ type: "reset", root: active.root });

    return;
  }
  if (command === "stop") {
    void running.close().finally(() => {
      active.dispose();
      parentPort?.close();
    });
  }
});
