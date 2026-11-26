import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { EFFECT_CASES } from "../../e2e/effect-cases/all-cases.ts";
import { LONG_CASES } from "../../e2e/effect-cases/floors.ts";
import { LIMIT_CASES } from "../../e2e/effect-cases/limits.ts";
import { MACHINE_CASES } from "../../e2e/machine-cases.ts";
import {
  EFFECTS_PER_JOB,
  LIMITS_PER_JOB,
  LONG_CASES_PER_JOB,
  rangeOf,
  selection,
  type Range,
} from "../../e2e/effect-cases/slices.ts";
import { TERMINAL_CASES } from "../../e2e/terminal-cases/cases.ts";
import { TERMINAL_RUNS_PER_JOB, runsIn, terminalSlice } from "../../e2e/terminal-cases/slices.ts";

const workflow = readFileSync(
  path.resolve(import.meta.dirname, "../../../../.github/workflows/ci.yml"),
  "utf8",
);

/** The ranges the CI matrix gives the effects jobs under `key`, in the order of their starts. */
function matrixRanges(key: "slice" | "limits" | "long"): readonly Range[] {
  // A matrix entry is written over several lines or on one, as the formatter fits it, so the key is found wherever it stands.
  return [...workflow.matchAll(new RegExp(`\\b${key}: "(\\d+:\\d*)"`, "gu"))]
    .map(([, text = ""]) => rangeOf(text))
    .sort((a, b) => a.from - b.from);
}

/** The jobs' ranges as the positions each really runs of a list of `total` cases. */
function positions(ranges: readonly Range[], total: number): readonly number[][] {
  return ranges.map(({ from, to }) =>
    Array.from({ length: Math.max(0, Math.min(to, total) - from) }, (_, index) => from + index),
  );
}

describe.each([
  ["effect", "slice", EFFECT_CASES.length, EFFECTS_PER_JOB],
  ["limit", "limits", LIMIT_CASES.length, LIMITS_PER_JOB],
  ["long", "long", LONG_CASES.length, LONG_CASES_PER_JOB],
] as const)("the CI matrix's %s jobs", (_kind, key, total, bound) => {
  const jobs = positions(matrixRanges(key), total);

  it("run every case once", () => {
    expect(jobs.flat()).toEqual(Array.from({ length: total }, (_, index) => index));
  });

  it("end in an open slice, so a case added at the end is run", () => {
    expect(matrixRanges(key).at(-1)?.to).toBe(Infinity);
  });

  it("each run no more cases than one job has time for", () => {
    expect(jobs.filter((cases) => cases.length > bound || cases.length === 0)).toEqual([]);
  });
});

describe("selection", () => {
  const all = { from: 0, to: Infinity };
  const none = { from: 0, to: 0 };

  it("drives everything when nothing narrows the run", () => {
    expect(selection({ effects: "", limits: "", long: "" })).toEqual({
      effects: all,
      limits: all,
      long: all,
      sessions: true,
    });
  });

  it("drives only the slice of the list it is given", () => {
    expect(selection({ effects: "20:40" })).toEqual({
      effects: { from: 20, to: 40 },
      limits: none,
      long: none,
      sessions: false,
    });
    expect(selection({ limits: "8:" })).toEqual({
      effects: none,
      limits: { from: 8, to: Infinity },
      long: none,
      sessions: false,
    });
    expect(selection({ long: "0:" })).toEqual({
      effects: none,
      limits: none,
      long: all,
      sessions: false,
    });
    expect(selection({ effects: "0:20" }).sessions).toBe(true);
  });

  it("drives the limit cases of a narrowed run only when it names them", () => {
    expect(selection({ only: "limit:x" }).limits).toEqual(all);
    expect(selection({ only: "MCP" }).limits).toEqual(none);
  });

  it("keeps the long cases of a narrowed run unless it is given a slice of the usual ones", () => {
    expect(selection({ only: "MCP" }).long).toEqual(all);
    expect(selection({ only: "MCP", effects: "0:1" }).long).toEqual(none);
    expect(selection({ only: "MCP", long: "0:1" })).toMatchObject({
      effects: none,
      long: { from: 0, to: 1 },
    });
  });

  it("refuses two slices at once and a slice it cannot read", () => {
    expect(() => selection({ effects: "0:1", limits: "0:1" })).toThrow("one of");
    expect(() => selection({ limits: "0:1", long: "0:1" })).toThrow("one of");
    expect(() => selection({ limits: "8" })).toThrow("from:to");
  });
});

describe("the CI matrix's terminal effects jobs", () => {
  const jobs = [...workflow.matchAll(/^\s+terminal: "(\d+:\d*)",$/gmu)]
    .map(([, text = ""]) => rangeOf(text))
    .sort((a, b) => a.from - b.from);
  const parts = jobs.map((range) =>
    terminalSlice(
      TERMINAL_CASES,
      `${String(range.from)}:${range.to === Infinity ? "" : String(range.to)}`,
    ),
  );

  it("run every case once", () => {
    expect(parts.flat()).toEqual(TERMINAL_CASES);
  });

  it("end in an open slice, so a case added at the end is run", () => {
    expect(jobs.at(-1)?.to).toBe(Infinity);
  });

  it("each make no more interactive runs than one job has time for", () => {
    expect(
      parts.filter((cases) => runsIn(cases) > TERMINAL_RUNS_PER_JOB || cases.length === 0),
    ).toEqual([]);
  });
});

/** The matrix entries of the workflow, each as the text between its braces. */
function matrixEntries(): readonly string[] {
  return [...workflow.matchAll(/^\s+- \{([^}]*)\}$/gmu)].map(([, body = ""]) => body);
}

describe("the CI job of the machine script", () => {
  it("installs bubblewrap when a machine case turns the subprocess environment scrub on, which Claude Code on Linux refuses to start without", () => {
    const scrubs = MACHINE_CASES.some((machineCase) =>
      [machineCase.given?.env, machineCase.setting.env].some((env) =>
        (env ?? "").split("\n").includes("CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1"),
      ),
    );
    const machineJobs = matrixEntries().filter((entry) => entry.includes('script: "e2e:machine"'));

    expect(scrubs).toBe(true);
    expect(machineJobs.length).toBeGreaterThan(0);
    expect(machineJobs.filter((entry) => !entry.includes("bubblewrap: true"))).toEqual([]);
    expect(workflow).toContain("${{ matrix.bubblewrap && 'bubblewrap' || '' }}");
  });
});
