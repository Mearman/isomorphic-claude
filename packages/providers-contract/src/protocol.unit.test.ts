import { describe, expect, it } from "vitest";
import { providerError } from "./errors.ts";
import { capabilities } from "./operations.ts";
import {
  PROTOCOL_VERSION,
  decodeValue,
  dispatch,
  encodeRequest,
  encodeValue,
  resultOf,
} from "./protocol.ts";
import type { AsyncProvider } from "./provider.ts";

/** One capability whose every operation answers as `overrides` says, and otherwise fails with ENOSYS. */
function capability(
  operations: Record<string, unknown>,
  overrides: Readonly<Partial<Record<string, (request: never) => Promise<unknown>>>>,
): Record<string, (request: never) => Promise<unknown>> {
  const fail = async (): Promise<never> => Promise.reject(providerError("ENOSYS", "stub"));

  return Object.fromEntries(Object.keys(operations).map((name) => [name, overrides[name] ?? fail]));
}

/** A provider built from the contract's own operation names, so a request for any real operation reaches it. */
function stub(
  overrides: Readonly<Partial<Record<string, (request: never) => Promise<unknown>>>>,
): AsyncProvider {
  // The functions take `never` so a test can answer with any shape: the dispatcher's schemas are what is under test.
  return {
    fs: capability(capabilities.fs, overrides),
    exec: capability(capabilities.exec, overrides),
    process: capability(capabilities.process, overrides),
    net: capability(capabilities.net, overrides),
  } as unknown as AsyncProvider;
}

describe("the byte encoding", () => {
  it("round-trips bytes nested in objects and arrays", () => {
    const value = { a: Uint8Array.of(0, 255, 7), b: [Uint8Array.of(), { c: "text" }], d: 3 };
    const wire: unknown = JSON.parse(JSON.stringify(encodeValue(value)));

    expect(decodeValue(wire)).toEqual(value);
  });

  it("carries a large buffer without overflowing the stack", () => {
    const big = new Uint8Array(500_000).fill(65);

    expect(decodeValue(encodeValue(big))).toEqual(big);
  });
});

describe("dispatch", () => {
  it("runs a valid request and returns the encoded result", async () => {
    const provider = stub({ readFile: async () => Promise.resolve(Uint8Array.of(1, 2, 3)) });
    const response = await dispatch(provider, encodeRequest(5, "fs", "readFile", { path: "/x" }));

    expect(response).toMatchObject({ v: PROTOCOL_VERSION, id: 5, ok: true });
    expect(resultOf(response).result).toEqual(Uint8Array.of(1, 2, 3));
  });

  it("answers a provider error with the error as data", async () => {
    const provider = stub({
      stat: async () => Promise.reject(providerError("ENOENT", "stat", { path: "/gone" })),
    });
    const response = await dispatch(
      provider,
      encodeRequest(1, "fs", "stat", { path: "/gone", follow: true }),
    );

    expect(() => resultOf(response)).toThrow(/ENOENT/);
    expect(response).toMatchObject({ ok: false, error: { code: "ENOENT", path: "/gone" } });
  });

  it.each([
    ["a message that is not a request", { nonsense: true }, "EINVAL"],
    ["another protocol version", { v: 2, id: 1, cap: "fs", op: "stat", args: {} }, "EINVAL"],
    ["an unknown operation", { v: 1, id: 1, cap: "fs", op: "format", args: {} }, "ENOSYS"],
    [
      "arguments that fail the schema",
      { v: 1, id: 1, cap: "fs", op: "stat", args: { path: "relative", follow: "yes" } },
      "EINVAL",
    ],
  ])("refuses %s", async (_name, message, code) => {
    const response = await dispatch(stub({}), message);

    expect(response).toMatchObject({ ok: false, error: { code } });
  });

  it("refuses a response that breaks the contract, and turns a stray exception into EIO", async () => {
    const wrong = stub({ readlink: async () => Promise.resolve(42) });
    const crashing = stub({
      readlink: async () => Promise.reject(new Error("boom")),
    });
    const request = encodeRequest(2, "fs", "readlink", { path: "/l" });

    expect(await dispatch(wrong, request)).toMatchObject({ ok: false, error: { code: "EIO" } });
    const crashed = await dispatch(crashing, request);

    expect(crashed).toMatchObject({ ok: false, error: { code: "EIO" } });
    expect(JSON.stringify(crashed)).toContain("boom");
  });
});
