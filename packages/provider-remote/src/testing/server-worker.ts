/**
 * A server in its own thread, for tests of the blocking bridge: the thread that blocks cannot answer its own requests. It serves a memory provider and reports its port.
 */
import { parentPort, workerData } from "node:worker_threads";
import { z } from "zod";
import { createMemoryProvider } from "provider-memory/memory-provider.ts";
import { serve } from "../server.ts";

const settings = z.object({ token: z.string() }).parse(workerData);
const memory = createMemoryProvider();
memory.fs.mkdir({ path: "/conformance", recursive: true });
const running = await serve({ provider: memory.async, token: settings.token, port: 0 });
parentPort?.postMessage({ port: running.port });
