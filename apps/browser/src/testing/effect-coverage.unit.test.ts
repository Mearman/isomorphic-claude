import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { manifestSchema } from "claude-runtime/docs-coverage/coverage.ts";
import { EFFECT_CASES, SCRIPTED_COVERS } from "../../e2e/effect-cases/all-cases.ts";
import { LONG_CASES } from "../../e2e/effect-cases/floors.ts";
import { LIMIT_CASES, limitNames } from "../../e2e/effect-cases/limits.ts";
import { MACHINE_LIMIT_NAMES } from "../../e2e/machine-cases.ts";
import { TERMINAL_CASES } from "../../e2e/terminal-cases/cases.ts";
import { terminalCaseNames } from "../../e2e/terminal-cases/types.ts";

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
const covered = new Set([
  ...[...EFFECT_CASES, ...LONG_CASES].flatMap((effect) => effect.covers),
  ...SCRIPTED_COVERS,
]);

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

  it("checks in the limit cases every name whose entry names them as its test, and only unsupported names", () => {
    const limited = new Set(LIMIT_CASES.flatMap(limitNames));
    const pointing = entries
      .filter(
        ([, entry]) =>
          entry.status === "unsupported" &&
          entry.test === "apps/browser/e2e/effect-cases/limits.ts",
      )
      .map(([name]) => name);

    expect(pointing.filter((name) => !limited.has(name))).toEqual([]);
    expect(
      entries.filter(([name, entry]) => limited.has(name) && entry.status !== "unsupported"),
    ).toEqual([]);
  });

  it("checks on a sandbox agent only names recorded as unsupported", () => {
    const unsupported = new Set(
      entries.filter(([, entry]) => entry.status === "unsupported").map(([name]) => name),
    );

    expect(MACHINE_LIMIT_NAMES.filter((name) => !unsupported.has(name))).toEqual([]);
  });

  it("names the terminal cases as the test of each name a terminal limit or failure case checks, every one unsupported", () => {
    const checked = TERMINAL_CASES.filter((terminalCase) => terminalCase.kind !== "effect")
      .flatMap(terminalCaseNames)
      .sort();
    const pointing = entries
      .filter(
        ([, entry]) =>
          entry.status === "unsupported" &&
          entry.test === "apps/browser/e2e/terminal-cases/cases.ts",
      )
      .map(([name]) => name)
      .sort();

    expect(checked).toEqual(pointing);
  });
});
