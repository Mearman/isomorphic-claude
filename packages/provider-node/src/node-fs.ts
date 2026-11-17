/**
 * The contract's `fs` capability over the real file system of this process, confined to a root.
 */
import fs from "node:fs";
import path from "node:path";
import type { StatData } from "providers-contract/operations.ts";
import type { SyncFileSystem } from "providers-contract/provider.ts";
import { Watches } from "providers-contract/watches.ts";
import type { WatchEvent } from "providers-contract/watches.ts";
import type { Confinement } from "./confine.ts";
import { guarded } from "./errors.ts";

/** The permission, setuid, setgid and sticky bits of a mode. */
const PERMISSION_BITS = 0o7777;
const MS_PER_SECOND = 1000;

/** The kind the contract reports for a Node `Stats` or `Dirent`. */
function kindOf(
  entry: Readonly<{
    isFile: () => boolean;
    isDirectory: () => boolean;
    isSymbolicLink: () => boolean;
  }>,
): StatData["type"] {
  if (entry.isFile()) return "file";
  if (entry.isDirectory()) return "directory";

  return entry.isSymbolicLink() ? "symlink" : "other";
}

/** The contract's description of a Node `Stats`. */
function describe(stats: fs.Stats): StatData {
  return {
    type: kindOf(stats),
    mode: stats.mode & PERMISSION_BITS,
    size: stats.size,
    uid: stats.uid,
    gid: stats.gid,
    ino: stats.ino,
    nlink: stats.nlink,
    atimeMs: stats.atimeMs,
    mtimeMs: stats.mtimeMs,
    ctimeMs: stats.ctimeMs,
    birthtimeMs: stats.birthtimeMs,
  };
}

/** A copy of `bytes` that is not a view on a larger buffer, so it can cross a boundary. */
function copyOf(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(bytes);
}

/** The file system of this process, and the way to close what it holds open. */
export interface NodeFileSystem {
  readonly fs: SyncFileSystem;
  /** Closes every watch. */
  endWatches: () => void;
}

/** The file system of this process, with every path checked against `confinement`. */
export function createNodeFileSystem(confinement: Readonly<Confinement>): NodeFileSystem {
  const watches = new Watches();
  const watchers = new Map<string, fs.FSWatcher>();
  const within = (target: string, syscall: string): string => {
    confinement.check(target, syscall);

    return target;
  };
  const run = <T>(syscall: string, target: string, work: (checked: string) => T): T =>
    guarded(syscall, target, () => work(within(target, syscall)));
  /** Like `run`, for the operations that only read what a path is, so that the root's ancestors may be asked about. */
  const runMetadata = <T>(syscall: string, target: string, work: (checked: string) => T): T =>
    guarded(syscall, target, () => {
      confinement.checkMetadata(target, syscall);

      return work(target);
    });

  const operations: SyncFileSystem = {
    stat: ({ path: target, follow }) =>
      runMetadata(follow ? "stat" : "lstat", target, (checked) =>
        describe(follow ? fs.statSync(checked) : fs.lstatSync(checked)),
      ),
    readFile: ({ path: target }) =>
      run("open", target, (checked) => copyOf(fs.readFileSync(checked))),
    writeFile: ({ path: target, data, flag, mode }) => {
      run("open", target, (checked) => {
        fs.writeFileSync(checked, data, { flag, ...(mode === undefined ? {} : { mode }) });
      });
    },
    readdir: ({ path: target }) =>
      run("scandir", target, (checked) =>
        fs
          .readdirSync(checked, { withFileTypes: true })
          .map((entry) => ({ name: entry.name, type: kindOf(entry) }))
          .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
      ),
    mkdir: ({ path: target, recursive, mode }) =>
      run("mkdir", target, (checked) =>
        fs.mkdirSync(checked, { recursive, ...(mode === undefined ? {} : { mode }) }),
      ),
    rmdir: ({ path: target }) => {
      run("rmdir", target, (checked) => {
        fs.rmdirSync(checked);
      });
    },
    unlink: ({ path: target }) => {
      run("unlink", target, (checked) => {
        fs.unlinkSync(checked);
      });
    },
    rm: ({ path: target, recursive, force }) => {
      run("rm", target, (checked) => {
        fs.rmSync(checked, { recursive, force });
      });
    },
    rename: ({ from, to }) => {
      guarded("rename", from, () => {
        fs.renameSync(within(from, "rename"), within(to, "rename"));
      });
    },
    copyFile: ({ from, to }) => {
      guarded("copyfile", from, () => {
        fs.copyFileSync(within(from, "copyfile"), within(to, "copyfile"));
      });
    },
    symlink: ({ target, path: linkPath }) => {
      run("symlink", linkPath, (checked) => {
        fs.symlinkSync(target, checked);
      });
    },
    readlink: ({ path: target }) =>
      runMetadata("readlink", target, (checked) => fs.readlinkSync(checked)),
    realpath: ({ path: target }) =>
      runMetadata("realpath", target, (checked) => fs.realpathSync(checked)),
    chmod: ({ path: target, mode }) => {
      run("chmod", target, (checked) => {
        fs.chmodSync(checked, mode);
      });
    },
    utimes: ({ path: target, atimeMs, mtimeMs }) => {
      run("utime", target, (checked) => {
        fs.utimesSync(checked, atimeMs / MS_PER_SECOND, mtimeMs / MS_PER_SECOND);
      });
    },
    link: ({ existing, path: target }) => {
      guarded("link", existing, () => {
        fs.linkSync(within(existing, "link"), within(target, "link"));
      });
    },
    lutimes: ({ path: target, atimeMs, mtimeMs }) => {
      run("lutime", target, (checked) => {
        fs.lutimesSync(checked, atimeMs / MS_PER_SECOND, mtimeMs / MS_PER_SECOND);
      });
    },
    statfs: ({ path: target }) =>
      run("statfs", target, (checked) => {
        const stats = fs.statfsSync(checked);

        return {
          blockSize: stats.bsize,
          blocks: stats.blocks,
          blocksFree: stats.bfree,
          blocksAvailable: stats.bavail,
          files: stats.files,
          filesFree: stats.ffree,
        };
      }),
    truncate: ({ path: target, length }) => {
      run("open", target, (checked) => {
        fs.truncateSync(checked, length);
      });
    },
    mkdtemp: ({ prefix }) =>
      guarded("mkdtemp", prefix, () => {
        within(path.dirname(prefix), "mkdtemp");

        return fs.mkdtempSync(prefix);
      }),
    open: ({ path: target, flags, mode }) =>
      run("open", target, (checked) =>
        fs.openSync(checked, flags, ...(mode === undefined ? [] : [mode])),
      ),
    close: ({ fd }) => {
      guarded("close", String(fd), () => {
        fs.closeSync(fd);
      });
    },
    read: ({ fd, length, position }) =>
      guarded("read", String(fd), () => {
        const buffer = new Uint8Array(length);
        const count = fs.readSync(fd, buffer, 0, length, position);

        return buffer.slice(0, count);
      }),
    write: ({ fd, data, position }) =>
      guarded("write", String(fd), () => fs.writeSync(fd, data, 0, data.length, position)),
    fstat: ({ fd }) => guarded("fstat", String(fd), () => describe(fs.fstatSync(fd))),
    ftruncate: ({ fd, length }) => {
      guarded("ftruncate", String(fd), () => {
        fs.ftruncateSync(fd, length);
      });
    },
    watch: ({ path: target, recursive }) =>
      run("watch", target, (checked) => {
        const real = fs.realpathSync(checked);
        const isDirectory = fs.statSync(real).isDirectory();
        const id = watches.start(real, recursive);
        const watcher = fs.watch(real, { recursive }, (event, filename) => {
          const changed = filename === null || !isDirectory ? real : path.join(real, filename);
          const known: WatchEvent = event === "rename" ? "rename" : "change";
          watches.deliver(known, changed);
        });
        watcher.on("error", () => {
          watches.end(id);
        });
        watchers.set(id, watcher);

        return { id };
      }),
    changes: ({ id, cursor }) => watches.read(id, cursor),
    unwatch: ({ id }) => {
      watches.end(id);
      watchers.get(id)?.close();
      watchers.delete(id);
    },
  };

  return {
    fs: operations,
    endWatches: () => {
      for (const watcher of watchers.values()) watcher.close();
      watchers.clear();
      watches.endAll();
    },
  };
}
