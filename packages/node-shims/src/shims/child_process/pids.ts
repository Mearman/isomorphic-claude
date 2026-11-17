/**
 * Which child a pid names, so `process.kill(pid)` and the negative pid of a process group reach the child the `child_process` shim started under it.
 */
import type { SignalName } from "providers-contract/process-constants.ts";

/** What the registry holds of a child: the way to signal it. */
type Signaller = (name: SignalName) => boolean;

const children = new Map<number, Signaller>();

/** Makes `pid` name the child that `signal` reaches, until `forgetChild`. */
export function registerChild(pid: number, signal: Signaller): void {
  children.set(pid, signal);
}

/** Forgets a child that has ended. */
export function forgetChild(pid: number): void {
  children.delete(pid);
}

/** Whether a child is registered under `pid` (or, as a group, under `-pid`). */
export function isChild(pid: number): boolean {
  return children.has(Math.abs(pid));
}

/** Sends `name` to the child under `pid` (a negative pid names its group, which the child leads), and returns whether there was one. */
export function signalChild(pid: number, name: SignalName): boolean {
  const signal = children.get(Math.abs(pid));

  return signal === undefined ? false : signal(name);
}
