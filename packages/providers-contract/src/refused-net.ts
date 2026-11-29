/**
 * The `net` capability of a provider that makes no connections of its own: every operation fails with `EACCES`, as the contract requires of a provider whose host information says `network: false`. It imports only `errors.ts`, so a shim or a provider that uses it adds nothing to the CLI bundle.
 */
import { providerError } from "./errors.ts";
import type { SyncNet } from "./provider.ts";

/** Fails as a connection the provider may not make. */
function refused(syscall: string): () => never {
  return () => {
    throw providerError("EACCES", syscall);
  };
}

/** A `net` capability whose every operation fails with `EACCES`. */
export function refusedNet(): SyncNet {
  return {
    connect: refused("connect"),
    read: refused("read"),
    write: refused("write"),
    close: refused("close"),
    fetch: refused("fetch"),
    response: refused("fetch"),
    certificates: refused("certificates"),
  };
}
