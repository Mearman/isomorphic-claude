import { describe, expect, it } from "vitest";
import { assertSetupRan } from "../../e2e/effect-cases/types.ts";

describe("assertSetupRan", () => {
  it("accepts a setup whose calls all succeeded, or that made none", () => {
    expect(() => {
      assertSetupRan([{ text: "done", isError: false }]);
      assertSetupRan([]);
    }).not.toThrow();
  });

  it("fails a setup with a refused call, naming what it was told", () => {
    expect(() => {
      assertSetupRan([
        { text: "done", isError: false },
        { text: "requested permissions to edit a sensitive file", isError: true },
      ]);
    }).toThrow("sensitive file");
  });
});
