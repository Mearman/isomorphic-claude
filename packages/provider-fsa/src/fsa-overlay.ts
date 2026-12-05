/**
 * Non-polluting in-memory POSIX overlay for `provider-fsa` tracking symlinks, hard-link groups, mode bits, timestamps, and stable inode numbers without writing extra files into a user's local directory.
 */
import { providerError } from "providers-contract/errors.ts";
import type { StatData } from "providers-contract/operations.ts";
import { resolveFrom, segmentsOf } from "providers-contract/paths.ts";

const FILE_MODE_BITS = 0o666;
const DIR_MODE_BITS = 0o777;
const UMASK_BITS = 0o022;

/** Default permission bits for files and directories backed by a directory handle. */
export const DEFAULT_FILE_MODE = FILE_MODE_BITS & ~UMASK_BITS;
export const DEFAULT_DIR_MODE = DIR_MODE_BITS & ~UMASK_BITS;
export const DEFAULT_LINK_MODE = DIR_MODE_BITS;
export const BLOCK_SIZE = 4096;
export const DEFAULT_BLOCKS = 2_000_000;
export const DEFAULT_FILES = 1_000_000;
const OWNER_ID = 1000;
const DIR_NLINK = 2;
const LINK_NLINK = 1;
const INITIAL_INO = 1;
const INITIAL_NEXT_INO = 2;
const MAX_SYMLINKS = 40;

/** Tracked POSIX attributes overriding or extending host `FileSystemFileHandle` metadata. */
export interface OverlayAttrs {
  mode?: number;
  atimeMs?: number;
  mtimeMs?: number;
  ctimeMs?: number;
  birthtimeMs?: number;
}

/** In-memory symbolic link entry. */
export interface OverlaySymlink {
  readonly ino: number;
  readonly target: string;
  mode: number;
  atimeMs: number;
  mtimeMs: number;
  ctimeMs: number;
  readonly birthtimeMs: number;
}

/** Group of POSIX hard-linked paths sharing one inode and backing file path. */
export interface HardLinkGroup {
  readonly ino: number;
  primary: string;
  readonly peers: Set<string>;
}

/** Resolved lookup outcome from {@link FsaOverlay.resolve}. */
export type ResolvedOverlayPath =
  | Readonly<{ kind: "symlink"; path: string; symlink: OverlaySymlink }>
  | Readonly<{ kind: "entry"; logicalPath: string; backingPath: string }>;

/** Normalises a POSIX path relative to `/`. */
export function normalizePosix(path: string): string {
  const parts = segmentsOf(path);

  return parts.length === 0 ? "/" : `/${parts.join("/")}`;
}

/** Splits a normalised non-root path into `{ parent, name }`. */
export function splitParent(normalized: string): {
  readonly parent: string;
  readonly name: string;
} {
  const idx = normalized.lastIndexOf("/");
  if (idx <= 0) return { parent: "/", name: normalized.slice(1) };

  return { parent: normalized.slice(0, idx), name: normalized.slice(idx + 1) };
}

function isDescendantOrSelf(candidate: string, prefix: string): boolean {
  return candidate === prefix || candidate.startsWith(prefix === "/" ? "/" : `${prefix}/`);
}

function rewritePrefix(path: string, oldPrefix: string, newPrefix: string): string {
  if (path === oldPrefix) return newPrefix;
  const suffix = path.slice(oldPrefix === "/" ? 1 : oldPrefix.length);

  return newPrefix === "/" ? suffix : `${newPrefix}${suffix}`;
}

/** Builds a contract `StatData` structure for a file, directory, or symlink. */
export function buildStatData(
  params: Readonly<{
    type: StatData["type"];
    ino: number;
    size: number;
    mode: number;
    nlink: number;
    atimeMs: number;
    mtimeMs: number;
    ctimeMs: number;
    birthtimeMs: number;
  }>,
): StatData {
  return {
    type: params.type,
    mode: params.mode,
    size: params.size,
    uid: OWNER_ID,
    gid: OWNER_ID,
    ino: params.ino,
    nlink: params.nlink,
    atimeMs: params.atimeMs,
    mtimeMs: params.mtimeMs,
    ctimeMs: params.ctimeMs,
    birthtimeMs: params.birthtimeMs,
  };
}

/** Maintains POSIX metadata overlays alongside a live `FileSystemDirectoryHandle`. */
export class FsaOverlay {
  private nextIno = INITIAL_NEXT_INO;

  private readonly inodes = new Map<string, number>([["/", INITIAL_INO]]);

  private readonly attrs = new Map<string, OverlayAttrs>();

  private readonly symlinks = new Map<string, OverlaySymlink>();

  private readonly hardLinks = new Map<string, HardLinkGroup>();

  inodeFor(path: string): number {
    const key = normalizePosix(path);
    const existing =
      this.hardLinks.get(key)?.ino ?? this.symlinks.get(key)?.ino ?? this.inodes.get(key);
    if (existing !== undefined) return existing;
    const allocated = this.nextIno++;
    this.inodes.set(key, allocated);

    return allocated;
  }

  attrsFor(path: string): OverlayAttrs | undefined {
    return this.attrs.get(this.backingPath(path));
  }

  symlinkAt(path: string): OverlaySymlink | undefined {
    return this.symlinks.get(normalizePosix(path));
  }

  hardLinkGroup(path: string): HardLinkGroup | undefined {
    return this.hardLinks.get(normalizePosix(path));
  }

  backingPath(path: string): string {
    const norm = normalizePosix(path);

    return this.hardLinks.get(norm)?.primary ?? norm;
  }

  nlinkFor(path: string, type: StatData["type"]): number {
    if (type === "directory") return DIR_NLINK;
    if (type === "symlink") return LINK_NLINK;
    const group = this.hardLinks.get(normalizePosix(path));

    return group === undefined ? LINK_NLINK : group.peers.size;
  }

  symlinksInDir(dirPath: string): { readonly name: string; readonly symlink: OverlaySymlink }[] {
    const parent = normalizePosix(dirPath);
    const result: { readonly name: string; readonly symlink: OverlaySymlink }[] = [];
    for (const [path, symlink] of this.symlinks.entries()) {
      const split = splitParent(path);
      if (split.parent === parent && split.name !== "") {
        result.push({ name: split.name, symlink });
      }
    }

    return result;
  }

  aliasNamesInDir(dirPath: string): string[] {
    const parent = normalizePosix(dirPath);
    const names: string[] = [];
    for (const [path, group] of this.hardLinks.entries()) {
      if (path === group.primary) continue;
      const split = splitParent(path);
      if (split.parent === parent && split.name !== "") {
        names.push(split.name);
      }
    }

    return names;
  }

  createSymlink(path: string, target: string): OverlaySymlink {
    const norm = normalizePosix(path);
    const now = Date.now();
    const entry: OverlaySymlink = {
      ino: this.nextIno++,
      target,
      mode: DEFAULT_LINK_MODE,
      atimeMs: now,
      mtimeMs: now,
      ctimeMs: now,
      birthtimeMs: now,
    };
    this.symlinks.set(norm, entry);

    return entry;
  }

  createHardLink(existingLogical: string, newPath: string): void {
    const existing = normalizePosix(existingLogical);
    const target = normalizePosix(newPath);
    let group = this.hardLinks.get(existing);
    if (group === undefined) {
      group = {
        ino: this.inodeFor(existing),
        primary: existing,
        peers: new Set([existing]),
      };
      this.hardLinks.set(existing, group);
    }
    group.peers.add(target);
    this.hardLinks.set(target, group);
  }

  setMode(path: string, mode: number): void {
    const norm = normalizePosix(path);
    const sym = this.symlinks.get(norm);
    const now = Date.now();
    if (sym !== undefined) {
      sym.mode = mode;
      sym.ctimeMs = now;

      return;
    }
    const backing = this.backingPath(norm);
    const current = this.attrs.get(backing) ?? {};
    this.attrs.set(backing, { ...current, mode, ctimeMs: now });
  }

  setTimes(path: string, times: Readonly<{ atimeMs: number; mtimeMs: number }>): void {
    const norm = normalizePosix(path);
    const sym = this.symlinks.get(norm);
    if (sym !== undefined) {
      sym.atimeMs = times.atimeMs;
      sym.mtimeMs = times.mtimeMs;

      return;
    }
    const backing = this.backingPath(norm);
    const current = this.attrs.get(backing) ?? {};
    this.attrs.set(backing, {
      ...current,
      atimeMs: times.atimeMs,
      mtimeMs: times.mtimeMs,
    });
  }

  recordWrite(path: string, mode?: number): void {
    const backing = this.backingPath(path);
    const now = Date.now();
    const existing = this.attrs.get(backing);
    this.attrs.set(backing, {
      ...existing,
      ...(mode !== undefined
        ? { mode }
        : existing?.mode === undefined
          ? {}
          : { mode: existing.mode }),
      mtimeMs: now,
      ctimeMs: now,
      birthtimeMs: existing?.birthtimeMs ?? now,
    });
  }

  recordAccess(path: string): void {
    const backing = this.backingPath(path);
    const existing = this.attrs.get(backing);
    this.attrs.set(backing, { ...existing, atimeMs: Date.now() });
  }

  /** Removes `path` from overlay tables. Returns the next peer path if a hard-link primary was unlinked while peers remain. */
  detach(path: string): { readonly migratePrimaryTo?: string } {
    const norm = normalizePosix(path);
    if (this.symlinks.delete(norm)) return {};
    const group = this.hardLinks.get(norm);
    if (group !== undefined) {
      group.peers.delete(norm);
      this.hardLinks.delete(norm);
      const remaining = [...group.peers];
      if (remaining.length === 0) {
        this.attrs.delete(norm);
        this.inodes.delete(norm);

        return {};
      }
      const nextPrimary = remaining[0];
      if (norm === group.primary && nextPrimary !== undefined) {
        const oldAttrs = this.attrs.get(norm);
        this.attrs.delete(norm);
        this.inodes.delete(norm);
        if (oldAttrs !== undefined) this.attrs.set(nextPrimary, oldAttrs);
        group.primary = nextPrimary;
        if (remaining.length === 1) {
          this.hardLinks.delete(nextPrimary);
          this.inodes.set(nextPrimary, group.ino);
        }

        return { migratePrimaryTo: nextPrimary };
      }
      if (remaining.length === 1 && nextPrimary !== undefined) {
        this.hardLinks.delete(nextPrimary);
        this.inodes.set(nextPrimary, group.ino);
      }

      return {};
    }
    this.attrs.delete(norm);
    this.inodes.delete(norm);

    return {};
  }

  detachSubtree(prefix: string): void {
    const norm = normalizePosix(prefix);
    for (const path of [...this.symlinks.keys()]) {
      if (isDescendantOrSelf(path, norm)) this.symlinks.delete(path);
    }
    for (const path of [...this.attrs.keys()]) {
      if (isDescendantOrSelf(path, norm)) this.attrs.delete(path);
    }
    for (const path of [...this.inodes.keys()]) {
      if (isDescendantOrSelf(path, norm)) this.inodes.delete(path);
    }
    for (const path of [...this.hardLinks.keys()]) {
      if (isDescendantOrSelf(path, norm)) this.detach(path);
    }
  }

  renameSubtree(oldPrefix: string, newPrefix: string): void {
    const from = normalizePosix(oldPrefix);
    const to = normalizePosix(newPrefix);
    if (from === to) return;

    const moveMap = <V>(map: Map<string, V>): void => {
      const updates: [string, V][] = [];
      for (const [key, value] of [...map.entries()]) {
        if (isDescendantOrSelf(key, from)) {
          map.delete(key);
          updates.push([rewritePrefix(key, from, to), value]);
        }
      }
      for (const [nextKey, value] of updates) {
        map.set(nextKey, value);
      }
    };

    moveMap(this.symlinks);
    moveMap(this.attrs);
    moveMap(this.inodes);

    const movedLinks: [string, HardLinkGroup][] = [];
    for (const [key, group] of [...this.hardLinks.entries()]) {
      if (isDescendantOrSelf(key, from)) {
        this.hardLinks.delete(key);
        const nextKey = rewritePrefix(key, from, to);
        group.peers.delete(key);
        group.peers.add(nextKey);
        if (group.primary === key) group.primary = nextKey;
        movedLinks.push([nextKey, group]);
      }
    }
    for (const [nextKey, group] of movedLinks) {
      this.hardLinks.set(nextKey, group);
    }
  }

  resolve(
    rawPath: string,
    options: Readonly<{ follow?: boolean; syscall: string; links?: number }>,
  ): ResolvedOverlayPath {
    const { follow = true, syscall, links = 0 } = options;
    if (links > MAX_SYMLINKS) throw providerError("ELOOP", syscall, { path: rawPath });
    const parts = segmentsOf(rawPath);
    if (parts.length === 0) return { kind: "entry", logicalPath: "/", backingPath: "/" };
    let current = "";
    const last = parts.length - 1;
    for (const [index, part] of parts.entries()) {
      current += `/${part}`;
      const sym = this.symlinks.get(current);
      if (sym !== undefined) {
        if (!follow && index === last) {
          return { kind: "symlink", path: current, symlink: sym };
        }
        const rest = index < last ? `/${parts.slice(index + 1).join("/")}` : "";
        const { parent } = splitParent(current);

        return this.resolve(`${resolveFrom(parent, sym.target)}${rest}`, {
          follow,
          syscall,
          links: links + 1,
        });
      }
    }
    const logical = current || "/";

    return { kind: "entry", logicalPath: logical, backingPath: this.backingPath(logical) };
  }

  resolveParent(
    rawPath: string,
    options: Readonly<{ syscall: string; links?: number }>,
  ): Readonly<{ parentPath: string; name: string; logicalPath: string }> {
    const { syscall, links = 0 } = options;
    if (links > MAX_SYMLINKS) throw providerError("ELOOP", syscall, { path: rawPath });
    const parts = segmentsOf(rawPath);
    if (parts.length === 0) return { parentPath: "/", name: "", logicalPath: "/" };
    let current = "";
    const last = parts.length - 1;
    for (const [index, part] of parts.entries()) {
      current += `/${part}`;
      if (index === last) {
        return {
          parentPath: index === 0 ? "/" : current.slice(0, current.lastIndexOf("/")),
          name: part,
          logicalPath: current,
        };
      }
      const sym = this.symlinks.get(current);
      if (sym !== undefined) {
        const rest = parts.slice(index + 1).join("/");
        const { parent } = splitParent(current);

        return this.resolveParent(`${resolveFrom(parent, sym.target)}/${rest}`, {
          syscall,
          links: links + 1,
        });
      }
    }

    return { parentPath: "/", name: "", logicalPath: "/" };
  }
}
