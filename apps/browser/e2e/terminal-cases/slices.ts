import { rangeOf, type Range } from "../effect-cases/slices.ts";
import { runsOf, type TerminalCase } from "./types.ts";

/** The most interactive runs one CI job of the terminal effects script makes, so a job stays inside the script's watchdog on a slow runner. */
export const TERMINAL_RUNS_PER_JOB = 20;

/** The cases at the positions `TERMINAL_SLICE=from:to` names, or every case when it is undefined or empty. */
export function terminalSlice(
  cases: readonly TerminalCase[],
  slice: string | undefined,
): readonly TerminalCase[] {
  const { from, to }: Range =
    slice === undefined || slice === "" ? { from: 0, to: Infinity } : rangeOf(slice);

  return cases.slice(from, Math.min(to, cases.length));
}

/** How many interactive runs the cases make between them. */
export function runsIn(cases: readonly TerminalCase[]): number {
  return cases.reduce((total, terminalCase) => total + runsOf(terminalCase), 0);
}
