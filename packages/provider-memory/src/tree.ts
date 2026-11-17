/**
 * The tree of the in-memory file system: files, directories and symlinks as plain nodes, and the lookups that follow symlinks the way POSIX does.
 */
import { providerError } from "providers-contract/errors.ts";

/** Permission bits of a new directory before the umask. */
export const DIRECTORY_MODE = 0o777;
/** Permission bits of a new file before the umask. */
export const FILE_MODE = 0o666;
/** Permission bits of a symlink: every user may follow it. */
export const LINK_MODE = 0o777;
/** The permission bits the umask clears from a new file or directory. */
export const UMASK = 0o022;
/** The most symlinks one lookup follows before it reports a loop. */
const MAX_LINKS = 40;

/** The times every node carries. */
export interface Times {
  atimeMs: number;
  mtimeMs: number;
  ctimeMs: number;
  birthtimeMs: number;
}

interface NodeBase extends Times {
  /** Permission bits only: the node's kind is its `type`. */
  mode: number;
  /** Stable for the life of the node, as an inode number is. */
  ino: number;
}

/** A regular file and its bytes. */
export interface FileNode extends NodeBase {
  type: "file";
  data: Uint8Array;
}

/** A directory and its entries by name. */
export interface DirNode extends NodeBase {
  type: "directory";
  children: Map<string, TreeNode>;
}

/** A symbolic link and the text it points to. */
export interface LinkNode extends NodeBase {
  type: "symlink";
  target: string;
}

/** Any node of the tree. */
export type TreeNode = FileNode | DirNode | LinkNode;

/** What a lookup found: the node and its path with every symlink resolved. */
export interface Located<N extends TreeNode = TreeNode> {
  node: N;
  full: string;
}

/** What a parent lookup found: the directory holding the last segment, that segment and the path with symlinks in the parent resolved. */
export interface Parented {
  dir: DirNode;
  name: string;
  full: string;
}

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

/** A file system tree and the clock and inode counter its nodes use. */
export class Tree {
  readonly root: DirNode;

  private nextIno = 1;

  constructor() {
    this.root = this.directory(DIRECTORY_MODE & ~UMASK);
  }

  /** The current time, in milliseconds. */
  now(): number {
    return Date.now();
  }

  /** The four times of a node created now. */
  stamp(): Times {
    const time = this.now();

    return { atimeMs: time, mtimeMs: time, ctimeMs: time, birthtimeMs: time };
  }

  /** The next inode number. */
  inode(): number {
    return this.nextIno++;
  }

  directory(mode: number): DirNode {
    return { type: "directory", mode, ino: this.inode(), ...this.stamp(), children: new Map() };
  }

  file(mode: number, data: Uint8Array): FileNode {
    return { type: "file", mode, ino: this.inode(), ...this.stamp(), data };
  }

  link(target: string): LinkNode {
    return { type: "symlink", mode: LINK_MODE, ino: this.inode(), ...this.stamp(), target };
  }

  /**
   * Resolves an absolute path to its node, following symlinks in every segment and in the last one unless `follow` is false. A symlink loop is ELOOP, a missing segment ENOENT and a file used as a directory ENOTDIR; each is reported under `syscall`.
   */
  locate(
    absolute: string,
    syscall: string,
    options: Readonly<{ follow?: boolean; links?: number }> = {},
  ): Located {
    const { follow = true, links = 0 } = options;
    if (links > MAX_LINKS) throw providerError("ELOOP", syscall, { path: absolute });
    const parts = segmentsOf(absolute);
    let node: TreeNode = this.root;
    let full = "";
    const last = parts.length - 1;
    for (const [index, name] of parts.entries()) {
      if (node.type !== "directory") throw providerError("ENOTDIR", syscall, { path: absolute });
      full += `/${name}`;
      const child: TreeNode | undefined = node.children.get(name);
      if (child === undefined) throw providerError("ENOENT", syscall, { path: absolute });
      node = child;
      if (node.type === "symlink" && (follow || index < last)) {
        const rest = index < last ? `/${parts.slice(index + 1).join("/")}` : "";
        const base = full.slice(0, full.lastIndexOf("/")) || "/";

        return this.locate(`${resolveFrom(base, node.target)}${rest}`, syscall, {
          follow,
          links: links + 1,
        });
      }
    }

    return { node, full: full || "/" };
  }

  /** Resolves the directory that holds the last segment of an absolute path, following symlinks in the segments before it. */
  locateParent(absolute: string, syscall: string, links = 0): Parented {
    if (links > MAX_LINKS) throw providerError("ELOOP", syscall, { path: absolute });
    const parts = segmentsOf(absolute);
    let node: DirNode = this.root;
    let full = "";
    const last = parts.length - 1;
    for (const [index, name] of parts.entries()) {
      full += `/${name}`;
      if (index === last) return { dir: node, name, full };
      const child: TreeNode | undefined = node.children.get(name);
      if (child === undefined) throw providerError("ENOENT", syscall, { path: absolute });
      if (child.type === "symlink") {
        const rest = parts.slice(index + 1).join("/");
        const base = full.slice(0, full.lastIndexOf("/")) || "/";

        return this.locateParent(`${resolveFrom(base, child.target)}/${rest}`, syscall, links + 1);
      }
      if (child.type !== "directory") throw providerError("ENOTDIR", syscall, { path: absolute });
      node = child;
    }

    return { dir: node, name: "", full };
  }
}
