/**
 * Runs before every other module: the npm polyfills read `process` while they initialise, before the full shim in process.ts exists. Importing this module installs a minimal `process` on the global object unless one is already there.
 */

import { BUN_VERSION } from "../bun/bun-version.ts";

/** The global object, as far as this module uses it. */
interface EarlyHost {
  process?: unknown;
}

/** The version of Node the shim reports. */
const NODE_VERSION = "24.19.0";

/** The minimal `process` the polyfills read while they initialise. */
export const earlyProcess = {
  // Node's `process` reads as `[object process]`, which libraries test while they initialise to tell Node from a browser.
  [Symbol.toStringTag]: "process",
  env: {},
  argv: [],
  version: `v${NODE_VERSION}`,
  versions: { bun: BUN_VERSION, node: NODE_VERSION },
  platform: "linux",
  browser: false,
  nextTick: <A extends readonly unknown[]>(callback: (...args: A) => unknown, ...args: A): void => {
    queueMicrotask(() => {
      callback(...args);
    });
  },
  cwd: (): string => "/",
  emitWarning: (): void => undefined,
  on: (): void => undefined,
  once: (): void => undefined,
  off: (): void => undefined,
  emit: (): void => undefined,
  stdout: {},
  stderr: {},
};

/** Installs `earlyProcess` on `host` when `host` has no `process` of its own. */
export function installEarlyProcess(host: EarlyHost): void {
  const present = Boolean(host.process);
  if (!present) Reflect.set(host, "process", earlyProcess);
}

installEarlyProcess(globalThis);

export const __processEarly = true;
