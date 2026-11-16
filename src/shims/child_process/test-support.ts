/**
 * What the tests of the `child_process` shim share: directories in the in-memory tree and in the real file system, and ways to run a script through the shim's shell and through the real one.
 */
import { spawnSync as nodeSpawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { spawnSync } from "../child_process.ts";
import fs from "../fs.ts";

let counter = 0;

/** A fresh directory of the in-memory tree holding the given files. */
export function vfsDirectory(files: Readonly<Record<string, string>> = {}): string {
  counter += 1;
  const base = `/cp-case-${String(counter)}`;
  fs.mkdirSync(base, { recursive: true });
  fs.seed(
    Object.fromEntries(Object.entries(files).map(([name, text]) => [`${base}/${name}`, text])),
  );

  return base;
}

const realDirectories: string[] = [];
export function realDirectory(): string {
  const base = mkdtempSync(nodePath.join(tmpdir(), "cp-shim-"));
  realDirectories.push(base);

  return base;
}

/** Removes the temporary directories the real shell ran in. */
export function removeRealDirectories(): void {
  for (const base of realDirectories) rmSync(base, { recursive: true, force: true });
}

/** Runs a script through the shim's shell. */
export function shell(
  script: string,
  cwd: string,
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync("sh", ["-c", script], { cwd, encoding: "utf8" });

  return { status: result.status, stdout: String(result.stdout), stderr: String(result.stderr) };
}

/** Runs a script through the real `sh`, for the subset both understand. */
export function realShell(
  script: string,
  cwd: string,
): { status: number | null; stdout: string; stderr: string } {
  const result = nodeSpawnSync("sh", ["-c", script], { cwd, encoding: "utf8" });

  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** Runs a program through the shim and returns its status and text output. */
export function run(
  command: string,
  args: readonly string[],
  cwd: string,
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(command, args, { cwd, encoding: "utf8" });

  return { status: result.status, stdout: String(result.stdout), stderr: String(result.stderr) };
}

/** Runs a script through the real `bash`, for the language both implement. */
export function realBash(
  script: string,
  cwd: string,
): { status: number | null; stdout: string; stderr: string } {
  const result = nodeSpawnSync("bash", ["-c", script], { cwd, encoding: "utf8" });

  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}
