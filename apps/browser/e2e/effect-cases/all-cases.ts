import { CORE_CASES } from "./core.ts";
import type { EffectCase } from "./types.ts";

/** Every case that shows a supported name taking effect, in the order they run: the core cases first, then each batch file's. */
export const EFFECT_CASES: readonly EffectCase[] = [...CORE_CASES];
