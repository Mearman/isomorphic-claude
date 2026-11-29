/**
 * A provider that sends every operation over a transport and validates what comes back against the contract's own response schemas, so a peer that breaks the contract is an `EIO` here and not a surprise later.
 */
import { providerError } from "providers-contract/errors.ts";
import { capabilities } from "providers-contract/operations.ts";
import type { CapabilityName } from "providers-contract/operations.ts";
import { encodeRequest, resultOf } from "providers-contract/protocol.ts";
import type { AsyncCapability, AsyncProvider } from "providers-contract/provider.ts";
import type { Transport } from "./transport.ts";

/** The operation names of a capability. */
function operationsOf(cap: CapabilityName): string[] {
  return Object.keys(capabilities[cap]);
}

/** Whether `table` has a function for each operation of `cap`, which is what makes it that capability. */
function isCapability<C extends CapabilityName>(
  table: Readonly<Record<string, unknown>>,
  cap: C,
): table is AsyncCapability<C> {
  return operationsOf(cap).every((name) => typeof table[name] === "function");
}

/** One capability over `transport`; `next` hands out the request ids. */
function remoteCapability<C extends CapabilityName>(
  cap: C,
  transport: Readonly<Transport>,
  next: () => number,
): AsyncCapability<C> {
  const table = Object.fromEntries(
    operationsOf(cap).map((op) => [
      op,
      async (request: unknown): Promise<unknown> => {
        const id = next();
        const reply = await transport.send(encodeRequest(id, cap, op, request));
        const { id: replyId, result } = resultOf(reply);
        if (replyId !== id) throw providerError("EIO", `${cap}.${op}`);
        const schemas: Record<string, { response: { parse: (value: unknown) => unknown } }> =
          capabilities[cap];
        const schema = schemas[op];
        if (schema === undefined) throw providerError("ENOSYS", `${cap}.${op}`);

        return schema.response.parse(result);
      },
    ]),
  );
  if (!isCapability(table, cap)) throw providerError("ENOSYS", cap);

  return table;
}

/** A provider whose operations run on the other end of `transport`. */
export function createRemoteProvider(transport: Readonly<Transport>): AsyncProvider {
  let counter = 0;
  const next = (): number => counter++;

  return {
    fs: remoteCapability("fs", transport, next),
    exec: remoteCapability("exec", transport, next),
    process: remoteCapability("process", transport, next),
    net: remoteCapability("net", transport, next),
  };
}
