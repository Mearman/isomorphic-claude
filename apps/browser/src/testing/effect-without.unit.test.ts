import { describe, expect, it } from "vitest";
import { withoutCovered } from "../../e2e/effect-cases/without.ts";

describe("withoutCovered", () => {
  const shows = (): undefined => undefined;

  it("leaves out the lines of covered variables and keeps the others", () => {
    expect(withoutCovered({ covers: ["B"], env: "A=1\nB=2\nBB=3", shows }).env).toBe("A=1\nBB=3");
  });

  it("leaves out each covered flag with its words, written apart or with an equals sign", () => {
    const flags = "--keep one --drop two words --dropped yes --drop=3 --last";

    expect(withoutCovered({ covers: ["--drop"], flags, shows }).flags).toBe(
      "--keep one --dropped yes --last",
    );
  });

  it("adds no variables or flags to a case that gives none", () => {
    const bare = withoutCovered({ covers: ["A"], shows });

    expect(bare).not.toHaveProperty("env");
    expect(bare).not.toHaveProperty("flags");
  });
});
