/** The most effect cases one CI job runs, so a job stays inside the effects script's watchdog on a slow runner. */
export const EFFECTS_PER_JOB = 20;
/** The most limit cases one CI job runs: each makes several runs of the page, so it takes a few effect cases' time. */
export const LIMITS_PER_JOB = 8;
/** The most long cases one CI job runs: each waits on the CLI's own floors and timings, some for over five minutes, so the bound keeps a job inside the effects script's watchdog. */
export const LONG_CASES_PER_JOB = 10;

/** What narrows a run of the effects script, each read from the environment; undefined or empty means not given. */
export interface Narrowing {
  /** `EFFECT_ONLY`, a development aid: the effect cases that cover a name containing it, or `limit` or `limit:<text>` for the limit cases. */
  readonly only?: string | undefined;
  /** `EFFECT_SLICE=from:to`: the effect cases at those positions. */
  readonly effects?: string | undefined;
  /** `LIMIT_SLICE=from:to`: the limit cases at those positions. */
  readonly limits?: string | undefined;
  /** `LONG_SLICE=from:to`: the long cases at those positions, the ones that wait on the CLI's floors and timings. */
  readonly long?: string | undefined;
}

/** A range of positions, `from` included and `to` not. */
export interface Range {
  readonly from: number;
  readonly to: number;
}

const NOTHING: Range = { from: 0, to: 0 };
const EVERYTHING: Range = { from: 0, to: Infinity };

/** The range `from:to` names, where an empty end is the end of the list. Throws for any other text, so a mistyped slice cannot run nothing and pass. */
export function rangeOf(slice: string): Range {
  const match = /^(\d+):(\d*)$/u.exec(slice);
  if (match === null) throw new Error(`a slice is from:to, not "${slice}"`);
  const [, from = "", to = ""] = match;

  return { from: Number(from), to: to === "" ? Infinity : Number(to) };
}

/**
 * Which positions of the three case lists a run drives, and whether it drives the session-flag cases.
 * A whole run drives everything. A run given a slice of one list drives that part and none of the others; the session-flag cases run in the effect slice that starts at the first case. A development run narrowed by name keeps every effect and long case to filter (only the slice's list when it is given one), and no limit case unless it names them.
 */
export function selection({ only, effects, limits, long }: Readonly<Narrowing>): {
  readonly effects: Range;
  readonly limits: Range;
  readonly long: Range;
  readonly sessions: boolean;
} {
  const effectSlice = effects === "" ? undefined : effects;
  const limitSlice = limits === "" ? undefined : limits;
  const longSlice = long === "" ? undefined : long;
  if ([effectSlice, limitSlice, longSlice].filter((slice) => slice !== undefined).length > 1) {
    throw new Error("a run takes one of EFFECT_SLICE, LIMIT_SLICE and LONG_SLICE");
  }
  if (only !== undefined) {
    const everyLimit = only === "limit" || only.startsWith("limit:");
    if (longSlice !== undefined) {
      return { effects: NOTHING, limits: NOTHING, long: rangeOf(longSlice), sessions: false };
    }

    return {
      effects: effectSlice === undefined ? EVERYTHING : rangeOf(effectSlice),
      limits: everyLimit ? EVERYTHING : NOTHING,
      long: effectSlice === undefined ? EVERYTHING : NOTHING,
      sessions: false,
    };
  }
  if (limitSlice !== undefined) {
    return { effects: NOTHING, limits: rangeOf(limitSlice), long: NOTHING, sessions: false };
  }
  if (longSlice !== undefined) {
    return { effects: NOTHING, limits: NOTHING, long: rangeOf(longSlice), sessions: false };
  }
  if (effectSlice !== undefined) {
    const range = rangeOf(effectSlice);

    return { effects: range, limits: NOTHING, long: NOTHING, sessions: range.from === 0 };
  }

  return { effects: EVERYTHING, limits: EVERYTHING, long: EVERYTHING, sessions: true };
}
