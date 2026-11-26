/**
 * Node's `path` for the browser. The process the shims present is a Linux one, so the functions at the top level are the POSIX ones; the program also reads `path.win32` on every platform, to judge whether a word of a command is a Windows path, so that half is served too.
 */
import posixPath from "path-browserify";
import fullPath from "path-browserify-win32";

/** The Windows path functions, with the same surface as Node's `path.win32`. */
export const win32: typeof posixPath.win32 = fullPath.win32;

/** The POSIX functions with the Windows ones as `win32`, a member the POSIX-only package leaves empty, and themselves as `posix`. */
const path = { ...posixPath, win32 };
path.posix = path;

export default path;
