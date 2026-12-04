/**
 * Runs the CLI bundle in a worker thread against a provider that lives in another process: the shims call it synchronously through the blocking bridge, which sends each call to the sandbox agent. This is the browser runner's job without a browser, so it sets the same globals before the bundle loads and ends when the CLI exits.
 */
import { writeFileSync } from "node:fs";
import process from "node:process";
import { parentPort, workerData } from "node:worker_threads";
import { z } from "zod";
import { toAsync } from "providers-contract/adapt.ts";
import { startNodeSyncRemote } from "provider-remote/node-sync.ts";
import { installVmInterpreter } from "node-shims/interpreter/install.ts";

declare global {
  /** The text assets of the bundle, keyed by their `/$bunfs/` id, which the host sets before it loads. */
  var __ASSETS: unknown;
}

const settings = z
  .object({
    bundleUrl: z.string(),
    assetsPath: z.string(),
    url: z.string(),
    token: z.string(),
    args: z.array(z.string()),
    env: z.record(z.string(), z.string()),
    cwd: z.string(),
    timeoutMs: z.number(),
    recordCalls: z.boolean(),
  })
  .parse(workerData);

/** What the CLI has written so far. */
const out = { stdout: "", stderr: "" };
const CONSOLE_STREAMS = [
  ["log", "stdout"],
  ["info", "stdout"],
  ["error", "stderr"],
  ["warn", "stderr"],
] as const;
const EXIT_POLL_MS = 50;
const SETTLE_MS = 200;
const ERROR_LIMIT = 600;

/** The code of a shim `process.exit`, which throws an object carrying `__exit`. */
function exitOf(value: unknown): number | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const code: unknown = Reflect.get(value, "__exit");

  return typeof code === "number" ? code : undefined;
}

/** The text of anything the CLI printed to the console. */
function lineOf(args: readonly unknown[]): string {
  return args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" ");
}

const WATCH_SETTLE_MS = 300;
const WATCH_WAIT_MS = 15_000;
const WATCH_STEP_MS = 50;

/**
 * Makes the shim's `fs.watch` (the one the bundle's `require("fs")` returns) watch a file of the agent's root through the remote provider, edits that file on the agent's machine with a plain `writeFileSync` that does not go through the provider, and reports whether the watcher heard of it.
 */
async function probeWatch(): Promise<{ heard: boolean; detail: string }> {
  const shimFs = globalThis.__NODE_MODULES?.fs;
  if (shimFs === undefined) return { heard: false, detail: "the shims were not registered" };
  const file = `${settings.cwd}/watch-probe.txt`;
  writeFileSync(file, "one");
  const events: string[] = [];
  const watcher = shimFs.watch(file, (event, filename) => {
    events.push(`${event} ${filename}`);
  });
  await new Promise<void>((resolve) => {
    setTimeout(resolve, WATCH_SETTLE_MS);
  });
  writeFileSync(file, "two");
  const waitForEvent = async (waited: number): Promise<void> => {
    if (events.length > 0 || waited >= WATCH_WAIT_MS) return;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, WATCH_STEP_MS);
    });
    await waitForEvent(waited + WATCH_STEP_MS);
  };
  await waitForEvent(0);
  watcher.close();

  return { heard: events.length > 0, detail: events.join("; ") || "no event" };
}

const remote = await startNodeSyncRemote({ url: settings.url, token: settings.token });
if (parentPort === null) throw new Error("remote-cli.worker.ts runs as a worker thread");

globalThis.__PROVIDER = {
  sync: remote.provider,
  async: {
    fs: toAsync<"fs">(remote.provider.fs),
    exec: toAsync<"exec">(remote.provider.exec),
    process: toAsync<"process">(remote.provider.process),
    net: toAsync<"net">(remote.provider.net),
  },
};
globalThis.__PROCESS_INIT = {
  argv: ["node", "/$bunfs/root/cli", ...settings.args],
  env: settings.env,
  cwd: settings.cwd,
};
globalThis.__ASSETS = JSON.parse(
  await (await import("node:fs/promises")).readFile(settings.assetsPath, "utf8"),
);
globalThis.__OUT = out;
/** The calls the CLI made on the shimmed modules, as `module.member`, with `!` after a member the shims lack and `~` after one that does nothing yet. */
const calls = new Set<string>();
if (settings.recordCalls) {
  globalThis.__SHIM_RECORDER = (record) => {
    const mark = record.kind === "missing" ? "!" : record.kind === "inert" ? "~" : "";
    calls.add(`${record.module}.${record.member}${mark}`);
  };
}
for (const [method, stream] of CONSOLE_STREAMS) {
  console[method] = (...args: readonly unknown[]) => {
    out[stream] += `${lineOf(args)}\n`;
  };
}
const errors: string[] = [];
const onExit = (value: unknown): boolean => {
  const code = exitOf(value);
  if (code === undefined) return false;
  globalThis.__EXIT = code;

  return true;
};
process.on("unhandledRejection", (reason) => {
  if (!onExit(reason)) errors.push(`unhandledRejection: ${String(reason).slice(0, ERROR_LIMIT)}`);
});
process.on("uncaughtException", (error) => {
  if (!onExit(error)) errors.push(`uncaughtException: ${String(error).slice(0, ERROR_LIMIT)}`);
});

let loaded = true;
try {
  // The `vm` shim's contexts run in this interpreter, and its calls are synchronous, so it is loaded before the program is, as the page's runner does.
  await installVmInterpreter();
  await import(settings.bundleUrl);
} catch (error) {
  loaded = onExit(error);
  if (!loaded) errors.push(`import: ${String(error).slice(0, ERROR_LIMIT)}`);
}
const started = performance.now();
await new Promise<void>((resolve) => {
  const poll = setInterval(() => {
    if (
      !loaded ||
      globalThis.__EXIT !== undefined ||
      performance.now() - started >= settings.timeoutMs
    ) {
      clearInterval(poll);
      resolve();
    }
  }, EXIT_POLL_MS);
});
await new Promise<void>((resolve) => {
  setTimeout(resolve, SETTLE_MS);
});
const watchProbe = await probeWatch();
parentPort.postMessage({
  exit: globalThis.__EXIT ?? null,
  out,
  errors,
  calls: [...calls].sort(),
  watch: watchProbe,
});
await remote.close();
