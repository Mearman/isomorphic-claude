import {
  frameMessageSchema,
  scenarioSchema,
  type FrameMessage,
  type Output,
} from "../page/protocol.ts";
import { consoleLine, describeError, exitOf, keptFiles, keptText } from "./dump.ts";
import { z } from "zod";

declare global {
  interface Window {
    /** The CLI's process description, read by the shim before the bundle runs. */
    __PROCESS_INIT?: { argv: string[]; env: Record<string, string>; cwd: string };
    /** The files the CLI starts with. */
    __VFS?: Record<string, string>;
    __ASSETS?: unknown;
    /** Set by the shim: the current files of its virtual file system. */
    __VFS_DUMP?: () => Record<string, Uint8Array>;
    /** Set by the runner from the CLI's output, read by the shim's console users. */
    __OUT?: Output;
    /** The exit code, once the CLI has exited. */
    __EXIT?: number;
  }
}

/** How often progress goes to the page. */
const PROGRESS_INTERVAL_MS = 500;
/** How often the runner checks for an exit. */
const POLL_INTERVAL_MS = 100;
/** Time allowed after the exit for the last output to be written. */
const SETTLE_MS = 200;
/** The time allowed when the scenario sets none. */
const FALLBACK_TIMEOUT_MS = 900_000;
const REJECTION_LIMIT = 600;
const IMPORT_LIMIT = 900;
/** Where the server serves the build-time CLI bundle, which a scenario without a `bundleUrl` runs. It is not part of this source, so the bundler must leave the import alone. */
const CLI_BUNDLE = "/cli.browser.mjs";
const ASSETS_URL = "/assets.json";
const CONSOLE_STREAMS = [
  ["log", "stdout"],
  ["info", "stdout"],
  ["error", "stderr"],
  ["warn", "stderr"],
] as const;

/** Sends a message to the page that embeds this frame. */
function post(message: FrameMessage): void {
  window.parent.postMessage(frameMessageSchema.parse(message), "*");
}

/** Runs one CLI process in this frame: each run is a new frame, so each is a new process. The page that embeds the frame sets `window.__SCENARIO` before it loads. */
async function main(): Promise<void> {
  const scenario = scenarioSchema.parse(window.parent.__SCENARIO);
  window.__PROCESS_INIT = {
    argv: ["node", "/$bunfs/root/cli", ...scenario.args],
    env: scenario.env,
    cwd: scenario.cwd,
  };
  window.__VFS = scenario.files;
  window.__ASSETS = scenario.assets ?? z.unknown().parse(await (await fetch(ASSETS_URL)).json());
  const errors: string[] = [];
  const out: Output = { stdout: "", stderr: "" };
  window.__OUT = out;
  for (const [method, stream] of CONSOLE_STREAMS) {
    const original = console[method].bind(console);
    console[method] = (...args: readonly unknown[]) => {
      out[stream] += `${consoleLine(args)}\n`;
      original(...args);
    };
  }
  const onExit = (value: unknown): boolean => {
    const code = exitOf(value);
    if (code === undefined) return false;
    window.__EXIT = code;

    return true;
  };
  const workFiles = (): Record<string, string> =>
    keptFiles(window.__VFS_DUMP === undefined ? {} : window.__VFS_DUMP());
  window.addEventListener("unhandledrejection", (event) => {
    if (onExit(event)) event.preventDefault();
    else errors.push(`unhandledrejection: ${describeError(event.reason, REJECTION_LIMIT)}`);
  });
  window.addEventListener("error", (event) => {
    if (onExit(event.error)) event.preventDefault();
    else errors.push(`error: ${describeError(event.error ?? event.message, REJECTION_LIMIT)}`);
  });
  const ticker = setInterval(() => {
    post({ type: "progress", out, files: workFiles() });
  }, PROGRESS_INTERVAL_MS);
  let loaded = true;
  try {
    await import(/* @vite-ignore */ scenario.bundleUrl ?? CLI_BUNDLE);
  } catch (error) {
    // A module that throws while it evaluates never started: nothing is left to run, so there is no time limit to wait out.
    loaded = onExit(error);
    if (!loaded) errors.push(`import: ${describeError(error, IMPORT_LIMIT)}`);
  }
  const limit = scenario.timeoutMs > 0 ? scenario.timeoutMs : FALLBACK_TIMEOUT_MS;
  const started = performance.now();
  await new Promise<void>((resolve) => {
    const poll = setInterval(() => {
      if (!loaded || window.__EXIT !== undefined || performance.now() - started >= limit) {
        clearInterval(poll);
        resolve();
      }
    }, POLL_INTERVAL_MS);
  });
  await new Promise<void>((resolve) => {
    setTimeout(resolve, SETTLE_MS);
  });
  clearInterval(ticker);
  post({ type: "done", out, exit: window.__EXIT ?? null, files: workFiles(), errors });
}

try {
  await main();
} catch (error) {
  // The process never started (the assets could not be read, the scenario was malformed): the page is told, with the files it sent unchanged, so the run does not hang.
  post({
    type: "done",
    out: window.__OUT ?? { stdout: "", stderr: "" },
    exit: null,
    files: keptText(window.__VFS ?? {}),
    errors: [`runner: ${describeError(error, IMPORT_LIMIT)}`],
  });
}
