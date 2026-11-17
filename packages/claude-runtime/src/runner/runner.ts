import {
  frameMessageSchema,
  scenarioSchema,
  type FrameMessage,
  type Scenario,
} from "../host/protocol.ts";
import { describeError, keptFiles, keptText } from "./dump.ts";
import { runProcess } from "./process-run.ts";
import { startSessionRun } from "./session-run.ts";

declare global {
  interface Window {
    /** The files the CLI starts with. */
    __VFS?: Record<string, string>;
    /** Set by the shim: the current files of its virtual file system. */
    __VFS_DUMP?: () => Record<string, Uint8Array>;
  }
}

/** The longest error text the page is told of. */
const FAILURE_LIMIT = 900;

/** Sends a message to the page that embeds this frame. */
function post(message: FrameMessage): void {
  window.parent.postMessage(frameMessageSchema.parse(message), "*");
}

/** Runs the CLI of `scenario` on a file system in this frame's memory, seeded from the scenario's files. */
async function runInMemory(scenario: Readonly<Scenario>): Promise<void> {
  window.__VFS = scenario.files;
  await runProcess({
    scenario,
    post,
    files: () => keptFiles(window.__VFS_DUMP === undefined ? {} : window.__VFS_DUMP()),
  });
}

/** Runs one CLI process for this frame: each run is a new frame, so each is a new process. The page that embeds the frame sets `window.__SCENARIO` before it loads. A scenario that names a session runs on that session's file system in workers, so what the process writes is the session's at once; any other runs in this frame on a file system in memory. */
async function main(): Promise<void> {
  const scenario = scenarioSchema.parse(window.parent.__SCENARIO);
  await (scenario.session === undefined ? runInMemory(scenario) : startSessionRun(scenario, post));
}

try {
  await main();
} catch (error) {
  // The process never started (the assets could not be read, the scenario was malformed): the page is told, with the files it sent unchanged, so the run does not hang.
  post({
    type: "done",
    out: { stdout: "", stderr: "" },
    exit: null,
    files: keptText(window.__VFS ?? {}),
    errors: [`runner: ${describeError(error, FAILURE_LIMIT)}`],
  });
}
