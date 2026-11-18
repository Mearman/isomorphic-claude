import { describe, expect, it } from "vitest";
import config from "../../../vitest.config.ts";

describe("the unit test timeouts", () => {
  it("give a hook as long as a test, since a hook runs the same work under the same load", () => {
    const { testTimeout, hookTimeout } = config.test ?? {};

    expect(testTimeout).toBeDefined();
    expect(hookTimeout).toBe(testTimeout);
  });
});
