/**
 * Sends a diagnostic line to the page's `globalThis.__LOG` sink, which the process shim installs. A no-op when the sink is absent, so a shim can log from any context.
 */
export function hostLog(message: string): void {
  const sink: unknown = Reflect.get(globalThis, "__LOG");
  if (typeof sink === "function") Reflect.apply(sink, globalThis, [message]);
}
