import type { EffectCase } from "./types.ts";

/**
 * The case as it runs without what it covers: each line of its variables that sets a covered name, and each covered flag with the words that follow it up to the next flag, is left out, and everything else it is given stays. A case that still shows its effect run this way is not evidence of it.
 */
export function withoutCovered(effect: Readonly<EffectCase>): EffectCase {
  const covered = new Set(effect.covers);
  const env = effect.env
    ?.split("\n")
    .filter((line) => !covered.has(line.split("=", 1)[0] ?? ""))
    .join("\n");
  const flags = effect.flags
    ?.split(/\s+(?=--)/u)
    .filter((part) => !covered.has(part.split(/[\s=]/u, 1)[0] ?? ""))
    .join(" ");

  return {
    ...effect,
    ...(env === undefined ? {} : { env }),
    ...(flags === undefined ? {} : { flags }),
  };
}
