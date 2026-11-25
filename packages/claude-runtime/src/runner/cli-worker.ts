/**
 * The thread the CLI runs on when its files live in a session: its file system is the bridge to the thread that holds the session's connection, which a blocking call may wait on (a page's main thread may not), and its shell runs here over that file system.
 */
import { toAsync } from "providers-contract/adapt.ts";
import type { SyncProvider } from "providers-contract/provider.ts";
import { createMemoryExec } from "provider-memory/exec/memory-exec.ts";
import { createSyncRemote } from "provider-remote/bridge.ts";
import { describeError, isKeptPath } from "./dump.ts";
import { runProcess } from "./process-run.ts";
import { terminalInputSchema, type TerminalInput } from "../host/protocol.ts";
import { runSchema } from "./session-protocol.ts";

const FAILURE_LIMIT = 900;

/** What is typed at the process's terminal, delivered once the process listens for it; what arrives before then waits. */
const typed: TerminalInput[] = [];
let deliverTyped: ((message: TerminalInput) => void) | undefined;
self.addEventListener("message", (event) => {
  const message = terminalInputSchema.safeParse(event.data);
  if (!message.success) return;
  if (deliverTyped === undefined) typed.push(message.data);
  else deliverTyped(message.data);
});

self.addEventListener(
  "message",
  (event) => {
    const { scenario, port } = runSchema.parse(event.data);
    const remote = createSyncRemote({
      worker: {
        postMessage: (message) => {
          port.postMessage(message);
        },
        terminate: () => {
          port.close();
        },
      },
    });
    const sync: SyncProvider = {
      fs: remote.provider.fs,
      exec: createMemoryExec(remote.provider.fs),
      process: remote.provider.process,
    };
    // The programs the CLI expects (the shell and the shim commands) are the same bytes in every run: writing them again keeps a session that was made without them, or whose copies were lost, runnable. The kept files are the session's own and are never written here.
    const encoder = new TextEncoder();
    for (const [path, text] of Object.entries(scenario.files)) {
      if (isKeptPath(path)) continue;
      sync.fs.mkdir({ path: path.slice(0, path.lastIndexOf("/")) || "/", recursive: true });
      sync.fs.writeFile({ path, data: encoder.encode(text), flag: "w" });
    }
    globalThis.__PROVIDER = {
      sync,
      async: {
        fs: toAsync<"fs">(sync.fs),
        exec: toAsync<"exec">(sync.exec),
        process: toAsync<"process">(sync.process),
      },
    };
    runProcess({
      scenario,
      post: (message) => {
        self.postMessage(message);
      },
      files: undefined,
      input: (deliver) => {
        deliverTyped = deliver;
        for (const message of typed.splice(0)) deliver(message);
      },
    }).catch((error: unknown) => {
      self.postMessage({
        type: "done",
        out: { stdout: "", stderr: "" },
        exit: null,
        errors: [`runner: ${describeError(error, FAILURE_LIMIT)}`],
      });
    });
  },
  { once: true },
);
