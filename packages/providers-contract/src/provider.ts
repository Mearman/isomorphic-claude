/**
 * The provider interfaces, derived from the operation schemas: an async form, which every provider implements and a transport can carry, and a sync form, which the Node shims call because Node's `*Sync` functions cannot wait.
 */
import type { z } from "zod";
import type { CapabilityName, capabilities } from "./operations.ts";

type Capabilities = typeof capabilities;

/** The request an operation takes. */
export type RequestOf<
  C extends CapabilityName,
  O extends keyof Capabilities[C],
> = Capabilities[C][O] extends {
  request: infer R extends z.ZodType;
}
  ? z.input<R>
  : never;

/** The response an operation returns. */
export type ResponseOf<
  C extends CapabilityName,
  O extends keyof Capabilities[C],
> = Capabilities[C][O] extends {
  response: infer R extends z.ZodType;
}
  ? z.output<R>
  : never;

/** One capability, as async functions: each takes its request object and resolves with its response, or rejects with a `ProviderError`. */
export type AsyncCapability<C extends CapabilityName> = {
  readonly [O in keyof Capabilities[C]]: (request: RequestOf<C, O>) => Promise<ResponseOf<C, O>>;
};

/** One capability, as sync functions: each returns its response or throws a `ProviderError`. */
export type SyncCapability<C extends CapabilityName> = {
  readonly [O in keyof Capabilities[C]]: (request: RequestOf<C, O>) => ResponseOf<C, O>;
};

/** The file system, async. */
export type AsyncFileSystem = AsyncCapability<"fs">;

/** The file system, sync. */
export type SyncFileSystem = SyncCapability<"fs">;

/** What backs the shims, async: a file system, a way to run programs and the facts of the host. */
export interface AsyncProvider {
  readonly fs: AsyncFileSystem;
  readonly exec: AsyncCapability<"exec">;
  readonly process: AsyncCapability<"process">;
}

/** What backs the shims, sync. */
export interface SyncProvider {
  readonly fs: SyncFileSystem;
  readonly exec: SyncCapability<"exec">;
  readonly process: SyncCapability<"process">;
}
