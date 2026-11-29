/**
 * The thread the CLI runs on when its provider lives in another thread: its file system and host are the bridge to the thread that holds the session's connection or the connection to a sandbox agent, which a blocking call may wait on (a page's main thread may not). A provider whose programs keep running in the background (a sandbox agent) runs the programs too; with any other the shell runs here over that file system.
 */
import { toAsync } from "providers-contract/adapt.ts";
import type { SyncProvider } from "providers-contract/provider.ts";
import { createMemoryExec } from "provider-memory/exec/memory-exec.ts";
import { SHIM_MARKER, SHIM_PROGRAM_MODE } from "provider-memory/shim-program.ts";
import { createSyncRemote } from "provider-remote/bridge.ts";
import { describeError, isKeptPath } from "./dump.ts";
import { heldLocations } from "../host/held.ts";
import { onMachine } from "../host/machine.ts";
import { readHeldFiles } from "./held-files.ts";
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
    const { scenario: asked, port } = runSchema.parse(event.data);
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
    const host = remote.provider.process.info({});
    // A provider whose programs keep running after they start is a real machine with programs of its own; any other has only the file system, and the shell runs here over it.
    const sync: SyncProvider = {
      fs: remote.provider.fs,
      exec: host.background ? remote.provider.exec : createMemoryExec(remote.provider.fs),
      process: remote.provider.process,
      net: remote.provider.net,
    };
    const scenario = asked.machine === undefined ? asked : onMachine(asked, host);
    // The programs the CLI expects (the shell and the shim commands) are the same bytes in every run: writing them again keeps a session that was made without them, or whose copies were lost, runnable. The kept files are the session's own and are never written here. A sandbox agent's files are its own, so nothing is written to it.
    const encoder = new TextEncoder();
    for (const [path, text] of asked.machine === undefined ? Object.entries(scenario.files) : []) {
      if (isKeptPath(path)) continue;
      sync.fs.mkdir({ path: path.slice(0, path.lastIndexOf("/")) || "/", recursive: true });
      sync.fs.writeFile({ path, data: encoder.encode(text), flag: "w" });
      // A program's file is an installed executable, whether this run made it or an earlier one did.
      if (text === SHIM_MARKER) sync.fs.chmod({ path, mode: SHIM_PROGRAM_MODE });
    }
    globalThis.__PROVIDER = {
      sync,
      async: {
        fs: toAsync<"fs">(sync.fs),
        exec: toAsync<"exec">(sync.exec),
        process: toAsync<"process">(sync.process),
        net: toAsync<"net">(sync.net),
      },
    };
    runProcess({
      scenario,
      post: (message) => {
        self.postMessage(message);
      },
      files: undefined,
      held: () => readHeldFiles(sync.fs, heldLocations(scenario.env, host.homedir)),
      input: (deliver) => {
        deliverTyped = deliver;
        for (const message of typed.splice(0)) deliver(message);
      },
      ...(host.network ? { machineNet: toAsync<"net">(sync.net) } : {}),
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
