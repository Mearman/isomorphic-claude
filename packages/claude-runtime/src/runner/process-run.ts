import { exitOf, consoleLine, describeError } from "./dump.ts";
import type { FrameMessage, Output, Scenario } from "../host/protocol.ts";
import { z } from "zod";

declare global {
  /** Bun's embedded text assets of the bundle, keyed by their `/$bunfs/` id, read by the bundle's `require`. */
  var __ASSETS: unknown;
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

/** What one process run needs. */
export interface ProcessRun {
  readonly scenario: Scenario;
  /** Passes a message to the page. */
  readonly post: (message: FrameMessage) => void;
  /** The files to report with the progress and the end, or none when the process runs on a session and the page reads them from it. */
  readonly files: (() => Record<string, string>) | undefined;
}

/**
 * Runs the CLI bundle in the realm that calls this (a frame or a worker): sets what the shims read from the global object, captures the console, loads the bundle, and posts progress until the process exits, throws or runs out of time, then the outcome. Whatever file system the shims run on must be in place before the call.
 */
export async function runProcess({ scenario, post, files }: ProcessRun): Promise<void> {
  globalThis.__PROCESS_INIT = {
    argv: ["node", "/$bunfs/root/cli", ...scenario.args],
    env: scenario.env,
    cwd: scenario.cwd,
  };
  globalThis.__ASSETS =
    scenario.assets ?? z.unknown().parse(await (await fetch(ASSETS_URL)).json());
  const errors: string[] = [];
  const out: Output = { stdout: "", stderr: "" };
  globalThis.__OUT = out;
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
    globalThis.__EXIT = code;

    return true;
  };
  const filesNow = (): { files?: Record<string, string> } =>
    files === undefined ? {} : { files: files() };
  globalThis.addEventListener("unhandledrejection", (event) => {
    if (onExit(event)) event.preventDefault();
    else errors.push(`unhandledrejection: ${describeError(event.reason, REJECTION_LIMIT)}`);
  });
  globalThis.addEventListener("error", (event) => {
    if (onExit(event.error)) event.preventDefault();
    else errors.push(`error: ${describeError(event.error ?? event.message, REJECTION_LIMIT)}`);
  });
  const ticker = setInterval(() => {
    post({ type: "progress", out, ...filesNow() });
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
      if (!loaded || globalThis.__EXIT !== undefined || performance.now() - started >= limit) {
        clearInterval(poll);
        resolve();
      }
    }, POLL_INTERVAL_MS);
  });
  await new Promise<void>((resolve) => {
    setTimeout(resolve, SETTLE_MS);
  });
  clearInterval(ticker);
  post({ type: "done", out, exit: globalThis.__EXIT ?? null, errors, ...filesNow() });
}
