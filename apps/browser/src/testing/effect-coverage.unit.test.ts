import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { manifestSchema } from "claude-runtime/docs-coverage/coverage.ts";
import { EFFECT_CASES, SCRIPTED_COVERS } from "../../e2e/effect-cases/all-cases.ts";
import { LIMIT_CASES } from "../../e2e/effect-cases/limits.ts";

const manifest = manifestSchema.parse(
  JSON.parse(
    readFileSync(
      path.resolve(
        import.meta.dirname,
        "../../../../packages/claude-runtime/env-vars-coverage.json",
      ),
      "utf8",
    ),
  ),
);

/** Every name the manifest classifies, with its entry, whichever kind it is. */
const entries = [...Object.entries(manifest.envVars), ...Object.entries(manifest.flags)];

/** The names some end-to-end case, or the script's own checks, shows taking effect. */
const covered = new Set([...EFFECT_CASES.flatMap((effect) => effect.covers), ...SCRIPTED_COVERS]);

describe("the manifest and the end-to-end cases agree", () => {
  it("has a case covering every name recorded as observed taking effect", () => {
    const uncovered = entries
      .filter(([, entry]) => entry.status !== "unsupported" && entry.evidence === "observed")
      .map(([name]) => name)
      .filter((name) => !covered.has(name));

    expect(uncovered).toEqual([]);
  });

  it("records every name a case covers as supported, so a name cannot be shown and unsupported", () => {
    const unsupported = entries
      .filter(([, entry]) => entry.status === "unsupported")
      .map(([name]) => name);

    expect(unsupported.filter((name) => covered.has(name))).toEqual([]);
  });

  it("has a case for no name the manifest does not list", () => {
    const listed = new Set(entries.map(([name]) => name));

    expect([...covered].filter((name) => !listed.has(name))).toEqual([]);
  });

  it("does not record a name unsupported merely because no test was completed for it", () => {
    const untried = entries
      .filter(
        ([, entry]) =>
          entry.status === "unsupported" && /^\s*not (verified|tested|tried)/iu.test(entry.reason),
      )
      .map(([name]) => name);

    expect(untried).toEqual([]);
  });

  it("checks in the limit cases exactly the names whose entry names them as its test, each unsupported", () => {
    const limited = LIMIT_CASES.flatMap((limit) => Object.keys(limit.env)).sort();
    const pointing = entries
      .filter(
        ([, entry]) =>
          entry.status === "unsupported" &&
          entry.test === "apps/browser/e2e/effect-cases/limits.ts",
      )
      .map(([name]) => name)
      .sort();

    expect(limited).toEqual(pointing);
  });
});
