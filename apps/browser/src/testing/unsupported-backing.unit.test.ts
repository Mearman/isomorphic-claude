import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { manifestSchema } from "claude-runtime/docs-coverage/coverage.ts";
import { RESERVED_ENV, RESERVED_FLAGS } from "claude-runtime/host/scenario.ts";
import { BUNDLE_FACTS } from "../../e2e/bundle-facts/facts.ts";
import { IGNORED_CASES } from "../../e2e/effect-cases/core.ts";
import { LIMIT_CASES, limitNames } from "../../e2e/effect-cases/limits.ts";
import { MACHINE_LIMIT_NAMES } from "../../e2e/machine-cases.ts";
import { TERMINAL_CASES } from "../../e2e/terminal-cases/cases.ts";
import { terminalCaseNames } from "../../e2e/terminal-cases/types.ts";
import { SYNC_SETTINGS } from "../../e2e/terminal-covers.ts";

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

/**
 * The checks an unsupported entry may name as its test, each with the names it checks: a limit run, a limit case on a sandbox agent, a bundle fact, the terminal script's limit, a terminal limit or failure case, the effects script's ignored flags, the page's reserved names and the design-fact unit test, each failing when the recorded reason stops being true. The design-fact test asserts its own list against the manifest, so its names are read from the manifest here.
 */
const CHECKS: Readonly<Record<string, ReadonlySet<string>>> = {
  "apps/browser/e2e/effect-cases/limits.ts": new Set(LIMIT_CASES.flatMap(limitNames)),
  "apps/browser/e2e/bundle-facts/facts.ts": new Set(BUNDLE_FACTS.flatMap((fact) => fact.names)),
  "apps/browser/e2e/terminal.e2e.ts": new Set(Object.keys(SYNC_SETTINGS)),
  "apps/browser/e2e/terminal-cases/cases.ts": new Set(
    TERMINAL_CASES.filter((terminalCase) => terminalCase.kind !== "effect").flatMap(
      terminalCaseNames,
    ),
  ),
  "apps/browser/e2e/effects.e2e.ts": new Set(IGNORED_CASES.flatMap((effect) => effect.covers)),
  "apps/browser/e2e/machine.e2e.ts": new Set(MACHINE_LIMIT_NAMES),
  "packages/claude-runtime/src/docs-coverage/reach.unit.test.ts": new Set([
    ...RESERVED_ENV,
    ...RESERVED_FLAGS,
  ]),
  "apps/browser/src/testing/runner-limits.unit.test.ts": new Set(
    [...Object.entries(manifest.envVars), ...Object.entries(manifest.flags)]
      .filter(
        ([, entry]) =>
          entry.status === "unsupported" &&
          entry.test === "apps/browser/src/testing/runner-limits.unit.test.ts",
      )
      .map(([name]) => name),
  ),
};

const unsupported = [
  ...Object.entries(manifest.envVars),
  ...Object.entries(manifest.flags),
].flatMap(([name, entry]) => (entry.status === "unsupported" ? [{ name, test: entry.test }] : []));

describe("every unsupported reason is backed by a check", () => {
  it("names, for every unsupported entry, a check that lists that name", () => {
    expect(
      unsupported
        .filter(({ name, test }) => CHECKS[test]?.has(name) !== true)
        .map(({ name, test }) => `${name} (${test})`),
    ).toEqual([]);
  });
});
