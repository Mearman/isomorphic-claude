/**
 * The async form of a capability that is natively sync: each operation runs when called and its result, or its error, arrives as a promise.
 */
import type { CapabilityName } from "./operations.ts";
import type { AsyncCapability, SyncCapability } from "./provider.ts";

/** Whether `table` has an operation for each one of `sync`, which is what makes it that capability in its async form. */
function isAsyncOf<C extends CapabilityName>(
  table: Readonly<Record<string, unknown>>,
  sync: Readonly<SyncCapability<C>>,
): table is AsyncCapability<C> {
  return Object.keys(sync).every((name) => typeof table[name] === "function");
}

/** `sync` with every operation returning a promise. A throw becomes a rejection, so callers see the same `ProviderError` either way. */
export function toAsync<C extends CapabilityName>(
  sync: Readonly<SyncCapability<C>>,
): AsyncCapability<C> {
  const table = Object.fromEntries(
    Object.entries(sync).map(([name, run]: [string, unknown]) => [
      name,
      async (request: unknown) =>
        new Promise((resolve) => {
          if (typeof run !== "function") throw new TypeError(`${name} is not an operation`);
          resolve(Reflect.apply(run, sync, [request]));
        }),
    ]),
  );
  if (!isAsyncOf(table, sync)) throw new TypeError("the capability has no operations");

  return table;
}
