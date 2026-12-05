/**
 * File-system adapters bridging `providers-contract` (`AsyncCapability<"fs">` and `SyncCapability<"fs">`) to `isomorphic-git` and the WASI `ripgrep` snapshot/sync VFS.
 */
import { isProviderError, providerError } from "providers-contract/errors.ts";
import type { StatData } from "providers-contract/operations.ts";
import { resolveFrom, segmentsOf } from "providers-contract/paths.ts";
import type { AsyncCapability, ResponseOf, SyncCapability } from "providers-contract/provider.ts";

/** One entry returned by `fs.readdir`. */
export type DirEntry = ResponseOf<"fs", "readdir">[number];

const MS_PER_SECOND = 1000;
const NS_PER_MS = 1_000_000;
const PERM_MASK = 0o777;
const S_IFREG = 0o100_000;
const S_IFDIR = 0o040_000;
const S_IFLNK = 0o120_000;
const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

/** Normalises a POSIX path relative to `base` (default `"/"`). */
export function resolvePosix(target: string, base = "/"): string {
  return resolveFrom(base, target);
}

/** Joins path segments relative to root `/`. */
export function joinPosix(base: string, ...parts: readonly string[]): string {
  return parts.reduce((acc, part) => resolveFrom(acc, part), resolveFrom("/", base));
}

/** Parent directory path of `target`. */
export function dirnamePosix(target: string): string {
  const parts = segmentsOf(target);
  if (parts.length <= 1) return "/";

  return `/${parts.slice(0, -1).join("/")}`;
}

/** Final segment of `target`. */
export function basenamePosix(target: string): string {
  const parts = segmentsOf(target);

  return parts[parts.length - 1] ?? "";
}

/** Node-compatible `Error` carrying `.code` (`ENOENT`, `EEXIST`, ...) expected by `isomorphic-git`. */
export interface NodeLikeError extends Error {
  code: string;
}

/** Converts a `ProviderError` into an `Error` carrying `.code` so `isomorphic-git` classifies `ENOENT`/`EEXIST` correctly. */
export function toNodeFsError(error: unknown): Error {
  if (!isProviderError(error)) {
    return error instanceof Error ? error : new Error(String(error));
  }
  const err = new Error(error.message);
  Object.defineProperty(err, "code", {
    value: error.data.code,
    enumerable: true,
    configurable: true,
  });

  return err;
}

/** POSIX-shaped stat object returned by {@link toGitFs}. */
export interface GitStat {
  readonly dev: number;
  readonly ino: number;
  readonly mode: number;
  readonly nlink: number;
  readonly uid: number;
  readonly gid: number;
  readonly rdev: number;
  readonly size: number;
  readonly blksize: number;
  readonly blocks: number;
  readonly atimeMs: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly birthtimeMs: number;
  readonly mtimeSeconds: number;
  readonly mtimeNanoseconds: number;
  readonly ctimeSeconds: number;
  readonly ctimeNanoseconds: number;
  readonly isFile: () => boolean;
  readonly isDirectory: () => boolean;
  readonly isSymbolicLink: () => boolean;
}

const BLKSIZE = 4096;

function toGitStat(data: Readonly<StatData>): GitStat {
  const kindBits =
    data.type === "directory" ? S_IFDIR : data.type === "symlink" ? S_IFLNK : S_IFREG;
  const fullMode = kindBits | (data.mode & PERM_MASK);

  return {
    dev: 1,
    ino: data.ino,
    mode: fullMode,
    nlink: data.nlink,
    uid: data.uid,
    gid: data.gid,
    rdev: 0,
    size: data.size,
    blksize: BLKSIZE,
    blocks: Math.ceil(data.size / BLKSIZE),
    atimeMs: data.atimeMs,
    mtimeMs: data.mtimeMs,
    ctimeMs: data.ctimeMs,
    birthtimeMs: data.birthtimeMs,
    mtimeSeconds: Math.floor(data.mtimeMs / MS_PER_SECOND),
    mtimeNanoseconds: Math.floor((data.mtimeMs % MS_PER_SECOND) * NS_PER_MS),
    ctimeSeconds: Math.floor(data.ctimeMs / MS_PER_SECOND),
    ctimeNanoseconds: Math.floor((data.ctimeMs % MS_PER_SECOND) * NS_PER_MS),
    isFile: () => data.type === "file",
    isDirectory: () => data.type === "directory",
    isSymbolicLink: () => data.type === "symlink",
  };
}

/** `isomorphic-git` compatible promise filesystem wrapper over `AsyncCapability<"fs">`. */
export interface GitFsClient {
  readonly promises: {
    readFile: (
      filepath: string,
      options?: Readonly<{ encoding?: string }> | string,
    ) => Promise<Uint8Array | string>;
    writeFile: (
      filepath: string,
      data: string | Uint8Array,
      options?: Readonly<{ mode?: number; encoding?: string }> | string,
    ) => Promise<void>;
    unlink: (filepath: string) => Promise<void>;
    readdir: (filepath: string) => Promise<string[]>;
    mkdir: (
      filepath: string,
      options?: Readonly<{ mode?: number; recursive?: boolean }>,
    ) => Promise<void>;
    rmdir: (filepath: string) => Promise<void>;
    stat: (filepath: string) => Promise<GitStat>;
    lstat: (filepath: string) => Promise<GitStat>;
    readlink: (filepath: string) => Promise<string>;
    symlink: (target: string, filepath: string) => Promise<void>;
    chmod: (filepath: string, mode: number) => Promise<void>;
  };
}

function wantsUtf8(options?: Readonly<{ encoding?: string }> | string): boolean {
  if (typeof options === "string") return options === "utf8" || options === "utf-8";

  return options?.encoding === "utf8" || options?.encoding === "utf-8";
}

function modeFromWriteOptions(
  options?: Readonly<{ mode?: number; encoding?: string }> | string,
): number | undefined {
  return typeof options === "object" && typeof options.mode === "number" ? options.mode : undefined;
}

/** Wraps an `AsyncCapability<"fs">` for direct use with `isomorphic-git`. */
export function toGitFs(fs: Readonly<AsyncCapability<"fs">>): GitFsClient {
  const wrap = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      throw toNodeFsError(error);
    }
  };

  return {
    promises: {
      readFile: async (filepath, options) =>
        wrap(async () => {
          const bytes = await fs.readFile({ path: resolveFrom("/", filepath) });

          return wantsUtf8(options) ? DECODER.decode(bytes) : bytes;
        }),

      writeFile: async (filepath, data, options) =>
        wrap(async () => {
          const mode = modeFromWriteOptions(options);
          await fs.writeFile({
            path: resolveFrom("/", filepath),
            data: typeof data === "string" ? ENCODER.encode(data) : new Uint8Array(data),
            flag: "w",
            ...(mode === undefined ? {} : { mode }),
          });
        }),

      unlink: async (filepath) => wrap(async () => fs.unlink({ path: resolveFrom("/", filepath) })),

      readdir: async (filepath) =>
        wrap(async () => {
          const entries = await fs.readdir({ path: resolveFrom("/", filepath) });

          return entries.map((entry) => entry.name);
        }),

      mkdir: async (filepath, options) =>
        wrap(async () => {
          const mode = options?.mode;
          await fs.mkdir({
            path: resolveFrom("/", filepath),
            recursive: options?.recursive === true,
            ...(mode === undefined ? {} : { mode }),
          });
        }),

      rmdir: async (filepath) => wrap(async () => fs.rmdir({ path: resolveFrom("/", filepath) })),

      stat: async (filepath) =>
        wrap(async () =>
          toGitStat(await fs.stat({ path: resolveFrom("/", filepath), follow: true })),
        ),

      lstat: async (filepath) =>
        wrap(async () =>
          toGitStat(await fs.stat({ path: resolveFrom("/", filepath), follow: false })),
        ),

      readlink: async (filepath) =>
        wrap(async () => fs.readlink({ path: resolveFrom("/", filepath) })),

      symlink: async (target, filepath) =>
        wrap(async () => fs.symlink({ target, path: resolveFrom("/", filepath) })),

      chmod: async (filepath, mode) =>
        wrap(async () => fs.chmod({ path: resolveFrom("/", filepath), mode })),
    },
  };
}

/** Synchronous read-only VFS subset consumed by WASI (`ripgrep-wasm`) and QuickJS module resolution. */
export interface SyncReadVfs {
  readonly stat: (path: string, follow: boolean) => StatData;
  readonly readdir: (path: string) => readonly DirEntry[];
  readonly readFile: (path: string) => Uint8Array<ArrayBuffer>;
  readonly readlink: (path: string) => string;
}

/** Exposes a synchronous `SyncCapability<"fs">` directly as a zero-copy {@link SyncReadVfs}. */
export function syncFsToReadVfs(fs: Readonly<SyncCapability<"fs">>): SyncReadVfs {
  return {
    stat: (path, follow) => fs.stat({ path: resolveFrom("/", path), follow }),
    readdir: (path) => fs.readdir({ path: resolveFrom("/", path) }),
    readFile: (path) => {
      const data = fs.readFile({ path: resolveFrom("/", path) });
      const copy = new Uint8Array(data.byteLength);
      copy.set(data);

      return copy;
    },
    readlink: (path) => fs.readlink({ path: resolveFrom("/", path) }),
  };
}

interface SnapshotNode {
  readonly stat: StatData;
  readonly entries?: readonly DirEntry[];
  readonly content?: Uint8Array<ArrayBuffer>;
  readonly linkTarget?: string;
}

/**
 * Snapshots `roots` from an `AsyncCapability<"fs">` into an in-memory {@link SyncReadVfs} so synchronous Wasm runtimes (such as `ripgrep-wasm` WASI and QuickJS `require`) can traverse real OPFS or FSA workspaces without JSPI or `Atomics.wait`.
 */
export async function snapshotReadVfs(
  fs: Readonly<AsyncCapability<"fs">>,
  roots: readonly string[],
): Promise<SyncReadVfs> {
  const nodes = new Map<string, SnapshotNode>();

  const captureEntry = async (path: string): Promise<void> => {
    const norm = resolveFrom("/", path);
    if (nodes.has(norm)) return;
    let lstat: StatData;
    try {
      lstat = await fs.stat({ path: norm, follow: false });
    } catch {
      return;
    }
    if (lstat.type === "symlink") {
      try {
        const linkTarget = await fs.readlink({ path: norm });
        nodes.set(norm, { stat: lstat, linkTarget });
      } catch {
        return;
      }

      return;
    }
    if (lstat.type === "file") {
      try {
        const bytes = await fs.readFile({ path: norm });
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        nodes.set(norm, { stat: lstat, content: copy });
      } catch {
        return;
      }

      return;
    }
    try {
      const entries = await fs.readdir({ path: norm });
      nodes.set(norm, { stat: lstat, entries });
      await Promise.all(
        entries.map(async (entry) =>
          captureEntry(norm === "/" ? `/${entry.name}` : `${norm}/${entry.name}`),
        ),
      );
    } catch {
      return;
    }
  };

  const ensureAncestors = async (path: string): Promise<void> => {
    const parts = segmentsOf(path);
    const prefixes = [
      "/",
      ...parts.slice(0, -1).map((_, idx) => `/${parts.slice(0, idx + 1).join("/")}`),
    ];
    await Promise.all(
      prefixes.map(async (prefix) => {
        if (nodes.has(prefix)) return;
        try {
          const st = await fs.stat({ path: prefix, follow: true });
          const entries = st.type === "directory" ? await fs.readdir({ path: prefix }) : undefined;
          nodes.set(prefix, {
            stat: st,
            ...(entries === undefined ? {} : { entries }),
          });
        } catch {
          return;
        }
      }),
    );
  };

  await Promise.all(
    roots.map(async (root) => {
      const abs = resolveFrom("/", root);
      await ensureAncestors(abs);
      await captureEntry(abs);
    }),
  );

  const followMax = 40;
  const resolveNode = (
    raw: string,
    follow: boolean,
    syscall: string,
    depth = 0,
  ): { readonly path: string; readonly node: SnapshotNode } => {
    if (depth > followMax) throw providerError("ELOOP", syscall, { path: raw });
    const norm = resolveFrom("/", raw);
    const parts = segmentsOf(norm);
    let prefix = "";
    for (const [idx, part] of parts.entries()) {
      prefix += `/${part}`;
      const candidate = nodes.get(prefix);
      if (candidate === undefined) throw providerError("ENOENT", syscall, { path: raw });
      if (candidate.stat.type === "symlink" && (follow || idx < parts.length - 1)) {
        const rest = idx < parts.length - 1 ? `/${parts.slice(idx + 1).join("/")}` : "";
        const base = dirnamePosix(prefix);

        return resolveNode(
          `${resolveFrom(base, candidate.linkTarget ?? "")}${rest}`,
          follow,
          syscall,
          depth + 1,
        );
      }
    }
    const found = nodes.get(norm);
    if (found === undefined) throw providerError("ENOENT", syscall, { path: raw });

    return { path: norm, node: found };
  };

  return {
    stat: (path, follow) => resolveNode(path, follow, follow ? "stat" : "lstat").node.stat,
    readdir: (path) => {
      const { node } = resolveNode(path, true, "scandir");
      if (node.stat.type !== "directory") throw providerError("ENOTDIR", "scandir", { path });

      return node.entries ?? [];
    },
    readFile: (path) => {
      const { node } = resolveNode(path, true, "open");
      if (node.stat.type === "directory") throw providerError("EISDIR", "open", { path });

      return node.content ?? new Uint8Array(0);
    },
    readlink: (path) => {
      const { node } = resolveNode(path, false, "readlink");
      if (node.stat.type !== "symlink" || node.linkTarget === undefined) {
        throw providerError("EINVAL", "readlink", { path });
      }

      return node.linkTarget;
    },
  };
}
