/**
 * The wire protocol: a versioned request and response envelope, the encoding of bytes in JSON, and `dispatch`, which validates a request against the operation schemas, runs it on an async provider and returns the response. A transport only has to move the JSON.
 */
import { z } from "zod";
import { ERROR_CODES, ProviderError, isProviderError, providerError } from "./errors.ts";
import type { ErrorData } from "./errors.ts";
import { capabilities } from "./operations.ts";
import type { CapabilityName } from "./operations.ts";
import type { AsyncProvider } from "./provider.ts";

/** The version of the protocol. A peer that receives another version refuses the message. */
export const PROTOCOL_VERSION = 1;

/** An error as data, as a response carries it. */
const errorDataSchema = z.object({
  code: z.enum(ERROR_CODES),
  syscall: z.string(),
  path: z.string().optional(),
  dest: z.string().optional(),
  message: z.string(),
});

const CAPABILITY_NAMES = [
  "fs",
  "exec",
  "process",
  "net",
] as const satisfies readonly CapabilityName[];

/** A request on the wire. */
export const requestSchema = z.object({
  v: z.literal(PROTOCOL_VERSION),
  id: z.number().int().nonnegative(),
  cap: z.enum(CAPABILITY_NAMES),
  op: z.string(),
  args: z.unknown(),
});

/** A response on the wire: the result, or the error as data. */
export const responseSchema = z.discriminatedUnion("ok", [
  z.object({
    v: z.literal(PROTOCOL_VERSION),
    id: z.number().int().nonnegative(),
    ok: z.literal(true),
    /** Absent when the operation has no result: JSON carries no `undefined`. */
    result: z.unknown().optional(),
  }),
  z.object({
    v: z.literal(PROTOCOL_VERSION),
    id: z.number().int().nonnegative(),
    ok: z.literal(false),
    error: errorDataSchema,
  }),
]);

/** A request on the wire. */
export type Request = z.infer<typeof requestSchema>;

/** A response on the wire. */
export type Response = z.infer<typeof responseSchema>;

const BYTES_KEY = "$bytes";
const CHUNK = 0x8000;

function toBase64(bytes: Readonly<Uint8Array>): string {
  let text = "";
  for (let offset = 0; offset < bytes.length; offset += CHUNK) {
    text += String.fromCharCode(...bytes.subarray(offset, offset + CHUNK));
  }

  return btoa(text);
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }

  return bytes;
}

/** The value with every `Uint8Array` replaced by `{ "$bytes": base64 }`, so `JSON.stringify` can carry it. */
export function encodeValue(value: unknown): unknown {
  if (value instanceof Uint8Array) return { [BYTES_KEY]: toBase64(value) };
  if (Array.isArray(value)) return value.map(encodeValue);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, encodeValue(entry)]),
    );
  }

  return value;
}

/** The inverse of `encodeValue`. */
export function decodeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decodeValue);
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value);
    const [first] = entries;
    if (entries.length === 1 && first?.[0] === BYTES_KEY && typeof first[1] === "string") {
      return fromBase64(first[1]);
    }

    return Object.fromEntries(entries.map(([key, entry]) => [key, decodeValue(entry)]));
  }

  return value;
}

/** A request as the JSON-safe value a transport sends. */
export function encodeRequest(id: number, cap: CapabilityName, op: string, args: unknown): Request {
  return { v: PROTOCOL_VERSION, id, cap, op, args: encodeValue(args) } satisfies Request;
}

/** A failed response. */
function failure(id: number, error: Readonly<ErrorData>): unknown {
  return { v: PROTOCOL_VERSION, id, ok: false, error } satisfies Response;
}

/** The operation schemas of a capability by operation name. */
function schemasOf(
  cap: CapabilityName,
  op: string,
): { request: z.ZodType; response: z.ZodType } | undefined {
  const table: Record<string, { request: z.ZodType; response: z.ZodType }> = capabilities[cap];

  return Object.hasOwn(table, op) ? table[op] : undefined;
}

/**
 * Runs one request message on a provider and returns the response message, both JSON-safe. A message that is not a request of this protocol version, an unknown operation, arguments that fail the operation's schema and a result that fails its response schema each give an error response, never a throw: a transport can send what this returns without a try block.
 */
export async function dispatch(provider: AsyncProvider, message: unknown): Promise<unknown> {
  const parsed = requestSchema.safeParse(message);
  if (!parsed.success) {
    const id = z.object({ id: z.number().int().nonnegative() }).safeParse(message);

    return failure(id.success ? id.data.id : 0, providerError("EINVAL", "dispatch").data);
  }
  const { id, cap, op } = parsed.data;
  const schemas = schemasOf(cap, op);
  if (schemas === undefined) return failure(id, providerError("ENOSYS", `${cap}.${op}`).data);
  const args = schemas.request.safeParse(decodeValue(parsed.data.args));
  if (!args.success) {
    return failure(id, {
      ...providerError("EINVAL", `${cap}.${op}`).data,
      message: `EINVAL: ${args.error.message}`,
    });
  }
  try {
    const run: unknown = Object.entries(provider[cap]).find(([name]) => name === op)?.[1];
    if (typeof run !== "function") return failure(id, providerError("ENOSYS", `${cap}.${op}`).data);
    const outcome: unknown = await Reflect.apply(run, provider[cap], [args.data]);
    const result = schemas.response.safeParse(outcome);
    if (!result.success) {
      return failure(id, {
        ...providerError("EIO", `${cap}.${op}`).data,
        message: `EIO: the provider's response does not match the contract: ${result.error.message}`,
      });
    }

    return {
      v: PROTOCOL_VERSION,
      id,
      ok: true,
      result: encodeValue(result.data),
    } satisfies Response;
  } catch (error) {
    if (isProviderError(error)) return failure(id, error.data);

    return failure(id, {
      ...providerError("EIO", `${cap}.${op}`).data,
      message: `EIO: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
}

/** The result of a response message, or its error thrown as a `ProviderError`; a message that is not a response of this protocol version is an `EIO`. */
export function resultOf(message: unknown): { id: number; result: unknown } {
  const parsed = responseSchema.safeParse(message);
  if (!parsed.success) throw providerError("EIO", "protocol");
  if (!parsed.data.ok) throw new ProviderError(parsed.data.error);

  return { id: parsed.data.id, result: decodeValue(parsed.data.result) };
}
