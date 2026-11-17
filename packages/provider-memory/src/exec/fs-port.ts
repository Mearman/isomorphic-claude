/**
 * The file functions the programs and the shell call, over the provider's file system. The names and results are Node's, so a program reads like one written for Node; the calls are the contract's. A run names the file system and the working directory with `withFileSystem`: a program runs synchronously, so the one in force is the one of the run it belongs to.
 */
import path from "path-browserify";
import type { StatData } from "providers-contract/operations.ts";
import type { SyncFileSystem } from "providers-contract/provider.ts";

const OCTAL = 8;

let current: { fs: SyncFileSystem; cwd: string } | undefined;

/** Runs `work` with `fileSystem` as the file system and `cwd` as the directory relative paths start from. */
export function withFileSystem<T>(fileSystem: SyncFileSystem, cwd: string, work: () => T): T {
  const previous = current;
  current = { fs: fileSystem, cwd };
  try {
    return work();
  } finally {
    current = previous;
  }
}

function files(): SyncFileSystem {
  if (current === undefined) throw new Error("no file system: a program ran outside a run");

  return current.fs;
}

/** The absolute form of a path, relative paths taken from the run's directory. */
function absolute(target: string): string {
  return path.resolve(current?.cwd ?? "/", target);
}

/** The Node `Stats` surface the programs use. */
export interface PortStats {
  size: number;
  mode: number;
  mtimeMs: number;
  isFile: () => boolean;
  isDirectory: () => boolean;
  isSymbolicLink: () => boolean;
}

function toStats(data: Readonly<StatData>): PortStats {
  return {
    size: data.size,
    mode: data.mode,
    mtimeMs: data.mtimeMs,
    isFile: () => data.type === "file",
    isDirectory: () => data.type === "directory",
    isSymbolicLink: () => data.type === "symlink",
  };
}

/** The entry of a directory listing with file types. */
export interface PortEntry {
  name: string;
  isFile: () => boolean;
  isDirectory: () => boolean;
}

export function statSync(
  target: string,
  options: Readonly<{ throwIfNoEntry: false }>,
): PortStats | undefined;
export function statSync(target: string): PortStats;
export function statSync(
  target: string,
  options?: Readonly<{ throwIfNoEntry?: boolean }>,
): PortStats | undefined {
  try {
    return toStats(files().stat({ path: absolute(target), follow: true }));
  } catch (error) {
    if (options?.throwIfNoEntry === false) return undefined;
    throw error;
  }
}

export function existsSync(target: string): boolean {
  try {
    files().stat({ path: absolute(target), follow: true });

    return true;
  } catch {
    return false;
  }
}

/** The text of a file, decoded as UTF-8. */
export function readFileSync(target: string): string {
  return new TextDecoder().decode(files().readFile({ path: absolute(target) }));
}

export function writeFileSync(
  target: string,
  text: string,
  options: Readonly<{ flag?: string }> = {},
): void {
  files().writeFile({
    path: absolute(target),
    data: new TextEncoder().encode(text),
    flag: options.flag === "a" ? "a" : "w",
  });
}

export function appendFileSync(target: string, text: string): void {
  writeFileSync(target, text, { flag: "a" });
}

export function mkdirSync(target: string, options: Readonly<{ recursive?: boolean }> = {}): void {
  files().mkdir({ path: absolute(target), recursive: options.recursive === true });
}

export function rmSync(
  target: string,
  options: Readonly<{ recursive?: boolean; force?: boolean }> = {},
): void {
  files().rm({
    path: absolute(target),
    recursive: options.recursive === true,
    force: options.force === true,
  });
}

export function readdirSync(target: string): string[];
export function readdirSync(
  target: string,
  options: Readonly<{ withFileTypes: true }>,
): PortEntry[];
export function readdirSync(
  target: string,
  options?: Readonly<{ withFileTypes?: boolean }>,
): string[] | PortEntry[] {
  const entries = files().readdir({ path: absolute(target) });
  if (options?.withFileTypes !== true) return entries.map((entry) => entry.name);

  return entries.map((entry) => ({
    name: entry.name,
    isFile: () => entry.type === "file",
    isDirectory: () => entry.type === "directory",
  }));
}

export function copyFileSync(from: string, to: string): void {
  files().copyFile({ from: absolute(from), to: absolute(to) });
}

export function renameSync(from: string, to: string): void {
  files().rename({ from: absolute(from), to: absolute(to) });
}

export function readlinkSync(target: string): string {
  return files().readlink({ path: absolute(target) });
}

export function chmodSync(target: string, mode: number | string): void {
  files().chmod({
    path: absolute(target),
    mode: typeof mode === "string" ? Number.parseInt(mode, OCTAL) : mode,
  });
}
