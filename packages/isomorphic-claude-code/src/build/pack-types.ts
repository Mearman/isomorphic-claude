/**
 * The shape of the shim pack and the paths its files appear under, shared by `shim-pack.ts` (which makes the pack) and `src/latest/pack.ts` (which serves it to the in-browser build).
 */
import { z } from "zod";

/** The directory every file of the pack appears to be under. */
export const PACK_ROOT = "/pack";

/** Where the shim sources are, in the pack. */
export const PACK_SHIM_DIR = `${PACK_ROOT}/src/shims`;

/** The entry file, in the pack. */
export const PACK_ENTRY = `${PACK_ROOT}/src/entry/browser-entry.ts`;

/** The files of the pack and how the imports in them resolve. */
export const shimPackSchema = z.object({
  /** Each file's text, by its path under `PACK_ROOT`. */
  files: z.record(z.string(), z.string()),
  /** For each importing file (or, for the package directory itself, `PACK_ROOT`), the file each import specifier resolved to when the pack was made. */
  resolutions: z.record(z.string(), z.record(z.string(), z.string())),
});

/** A pack of the shims and their packages. */
export type ShimPack = z.infer<typeof shimPackSchema>;
