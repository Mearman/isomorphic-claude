/**
 * The path arithmetic every provider shares: absolute POSIX paths split into segments with `.` dropped and `..` applied, and a target taken relative to a directory. This module has no dependencies.
 */

/** The segments of an absolute path, with `.` dropped and `..` applied. */
export function segmentsOf(absolute: string): string[] {
  const segments: string[] = [];
  for (const part of absolute.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") segments.pop();
    else segments.push(part);
  }

  return segments;
}

/** The absolute, normalised path of `target` taken relative to the directory `base`. */
export function resolveFrom(base: string, target: string): string {
  return `/${segmentsOf(target.startsWith("/") ? target : `${base}/${target}`).join("/")}`;
}
