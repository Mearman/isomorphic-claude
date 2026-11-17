import { describe, expect, it } from "vitest";
import { ProviderError, isProviderError, providerError } from "./errors.ts";

/** A class with the same name and shape as `ProviderError` that is not it, as a second copy of the module in a bundle would be. */
class OtherCopyOfProviderError extends Error {
  readonly data: unknown;

  constructor(data: unknown) {
    super("copy");
    this.name = "ProviderError";
    this.data = data;
  }
}

describe("isProviderError", () => {
  it("recognises the class and a second copy of it", () => {
    expect(isProviderError(providerError("ENOENT", "open", { path: "/x" }))).toBe(true);
    expect(
      isProviderError(
        new OtherCopyOfProviderError({ code: "EACCES", syscall: "open", message: "denied" }),
      ),
    ).toBe(true);
    expect(
      isProviderError(new ProviderError({ code: "EIO", syscall: "read", message: "EIO" })),
    ).toBe(true);
  });

  it("refuses what only looks similar", () => {
    expect(isProviderError(new Error("ENOENT"))).toBe(false);
    expect(
      isProviderError(
        new OtherCopyOfProviderError({ code: "NOPE", syscall: "open", message: "m" }),
      ),
    ).toBe(false);
    expect(isProviderError(new OtherCopyOfProviderError(undefined))).toBe(false);
    expect(isProviderError({ name: "ProviderError", data: { code: "ENOENT" } })).toBe(false);
    expect(isProviderError(undefined)).toBe(false);
  });
});
