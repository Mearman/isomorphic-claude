/**
 * Minimal `bun:jsc` hooks that Bun-targeted code requires when `process.versions.bun` is set: JIT optimiser hints, GC triggers, microtask draining and shallow memory probes are safe no-ops or empty snapshots in the browser.
 */

/** Empty heap statistics snapshot matching the shape callers of `bun:jsc.heapStats()` read. */
export interface HeapStatsSnapshot {
  readonly objectTypeCounts: Record<string, number>;
}

/** Browser shim of the `bun:jsc` built-in module. */
export const bunJsc = {
  noInline: (): void => undefined,
  fullGC: (): void => undefined,
  drainMicrotasks: (): void => undefined,
  bytecodeOrderStats: (): Record<string, number> | undefined => undefined,
  heapStats: (): HeapStatsSnapshot => ({ objectTypeCounts: {} }),
  estimateShallowMemoryUsageOf: (): number => 0,
};
