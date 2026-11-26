/**
 * The files that stand for the shims' built-in programs on the in-memory machine, and the mode that marks them as installed executables.
 */

/** The text of a file that stands for the built-in program of its name: run by path, it runs that program, as an executable at that path would. */
export const SHIM_MARKER = "#!shim\n";

/** The mode of a file holding the shim marker once it is seeded: an executable any user may run, as an installed program is. */
export const SHIM_PROGRAM_MODE = 0o755;
