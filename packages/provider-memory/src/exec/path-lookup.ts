/**
 * How the memory shell finds a program named without a path: as a shell does, in the directories of `PATH`.
 */
import path from "path-browserify";
import * as fs from "./fs-port.ts";

/**
 * The first file named `name` in the directories of `pathVariable` (colon-separated; an empty entry is the working directory, as in a shell), or undefined when none holds one.
 * @param name - A program name without a `/`.
 * @param pathVariable - The `PATH` of the environment the program runs in.
 * @param cwd - The working directory an empty entry stands for.
 */
export function findOnPath(
  name: string,
  pathVariable: string | undefined,
  cwd: string,
): string | undefined {
  return (pathVariable ?? "")
    .split(":")
    .map((directory) => path.resolve(cwd, directory, name))
    .find((file) => fs.existsSync(file) && fs.statSync(file).isFile());
}
