/**
 * Bridges `providers-contract` `AsyncCapability<"fs">` to Unkernel's `Fs` 9p mount interface with explicit cache hints (`version: 0`) and synchronized host/guest handoffs avoiding 9p `metatimeout=1000` stale visibility races.
 */
import { isProviderError } from "providers-contract/errors.ts";
import type { StatData } from "providers-contract/operations.ts";
import { resolveFrom } from "providers-contract/paths.ts";
import type { AsyncCapability } from "providers-contract/provider.ts";
import type {
  Fs,
  FsAttr,
  FsDirEntry,
  FsFile,
  FsFileType,
  FsOpenFlags,
  KernelHandle,
} from "unkernel/web";

const DEFAULT_UID_GID = 1000;
const DIR_PERM = 0o755;
const FILE_PERM = 0o644;
const LINK_PERM = 0o777;
const PERM_MASK = 0o777;
const DEFAULT_HANDOFF_SYNC_TIMEOUT_MS = 10_000;

function toFsFileType(type: StatData["type"]): FsFileType {
  if (type === "directory") return "dir";
  if (type === "symlink") return "symlink";

  return "file";
}

function mapContractError(error: unknown): Error {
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

function statToFsAttr(stat: Readonly<StatData>): FsAttr {
  const defaultPerm =
    stat.type === "directory" ? DIR_PERM : stat.type === "symlink" ? LINK_PERM : FILE_PERM;

  return {
    type: toFsFileType(stat.type),
    mode: stat.mode & PERM_MASK || defaultPerm,
    size: stat.size,
    uid: DEFAULT_UID_GID,
    gid: DEFAULT_UID_GID,
    nlink: stat.nlink,
    atimeMs: stat.atimeMs,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    ino: stat.ino,
    // Disable guest data cache retention across 9p open boundaries where supported.
    version: 0,
  };
}

/**
 * Adapts any `AsyncCapability<"fs">` (`provider-memory`, `provider-opfs`, `provider-fsa`, `provider-idb`) into an Unkernel `Fs` mount source. Because Unkernel mounts 9p with fixed `cache=readahead,metatimeout=1000`, coordinate host/guest writers with {@link synchronizeMountHandoff} or route writes through the guest.
 */
export function createContractMountFs(
  fs: Readonly<AsyncCapability<"fs">>,
  options: Readonly<{ readOnly?: boolean; rootPrefix?: string }> = {},
): Fs {
  const rootPrefix = resolveFrom("/", options.rootPrefix ?? "/");
  const readOnly = options.readOnly === true;

  const mapPath = (guestRel: string): string =>
    resolveFrom(rootPrefix, `.${resolveFrom("/", guestRel)}`);

  const assertWritable = (): void => {
    if (readOnly) {
      const err = new Error("read-only file system");
      Object.defineProperty(err, "code", { value: "EROFS", enumerable: true });
      throw err;
    }
  };

  const openFileHandle = async (
    hostPath: string,
    flags: Readonly<FsOpenFlags>,
  ): Promise<FsFile> => {
    let buffer: Uint8Array<ArrayBuffer>;
    if (flags.truncate) {
      assertWritable();
      buffer = new Uint8Array(0);
      await fs.writeFile({ path: hostPath, data: buffer, flag: "w" });
    } else {
      buffer = await fs.readFile({ path: hostPath });
    }

    let dirty = false;
    const flushIfDirty = async (): Promise<void> => {
      if (!dirty || !flags.write) return;
      assertWritable();
      dirty = false;
      await fs.writeFile({ path: hostPath, data: buffer, flag: "w" });
    };

    return {
      read: (offset, length) => {
        if (offset >= buffer.byteLength) return new Uint8Array(0);

        return buffer.slice(offset, Math.min(buffer.byteLength, offset + length));
      },
      write: async (offset, data) => {
        if (!flags.write) {
          const err = new Error("file opened read-only");
          Object.defineProperty(err, "code", { value: "EACCES", enumerable: true });
          throw err;
        }
        assertWritable();
        const start = flags.append ? buffer.byteLength : offset;
        const needed = start + data.byteLength;
        if (needed > buffer.byteLength) {
          const grown = new Uint8Array(needed);
          grown.set(buffer);
          buffer = grown;
        }
        buffer.set(data, start);
        dirty = true;
        await flushIfDirty();

        return data.byteLength;
      },
      getattr: async () => statToFsAttr(await fs.stat({ path: hostPath, follow: false })),
      setattr: async (attr) => {
        if (attr.size !== undefined) {
          assertWritable();
          const resized = new Uint8Array(attr.size);
          resized.set(buffer.subarray(0, Math.min(buffer.byteLength, attr.size)));
          buffer = resized;
          dirty = true;
          await flushIfDirty();
        }
        if (attr.mode !== undefined) {
          assertWritable();
          await fs.chmod({ path: hostPath, mode: attr.mode });
        }
      },
      fsync: flushIfDirty,
      close: flushIfDirty,
    };
  };

  return {
    getattr: async (p) => {
      try {
        return statToFsAttr(await fs.stat({ path: mapPath(p), follow: false }));
      } catch (error) {
        throw mapContractError(error);
      }
    },
    readdir: async (p): Promise<FsDirEntry[]> => {
      try {
        const entries = await fs.readdir({ path: mapPath(p) });

        return entries.map((entry) => ({
          name: entry.name,
          type: toFsFileType(entry.type),
        }));
      } catch (error) {
        throw mapContractError(error);
      }
    },
    open: async (p, flags) => {
      try {
        if (flags.write) assertWritable();

        return await openFileHandle(mapPath(p), flags);
      } catch (error) {
        throw mapContractError(error);
      }
    },
    create: async (p, mode) => {
      try {
        assertWritable();
        const hostPath = mapPath(p);
        await fs.writeFile({ path: hostPath, data: new Uint8Array(0), flag: "wx", mode });

        return await openFileHandle(hostPath, {
          read: true,
          write: true,
          truncate: false,
          append: false,
        });
      } catch (error) {
        throw mapContractError(error);
      }
    },
    mkdir: async (p, mode) => {
      try {
        assertWritable();
        await fs.mkdir({ path: mapPath(p), recursive: false, mode });
      } catch (error) {
        throw mapContractError(error);
      }
    },
    symlink: async (p, target) => {
      try {
        assertWritable();
        await fs.symlink({ target, path: mapPath(p) });
      } catch (error) {
        throw mapContractError(error);
      }
    },
    readlink: async (p) => {
      try {
        return await fs.readlink({ path: mapPath(p) });
      } catch (error) {
        throw mapContractError(error);
      }
    },
    remove: async (p, dir) => {
      try {
        assertWritable();
        if (dir) await fs.rmdir({ path: mapPath(p) });
        else await fs.unlink({ path: mapPath(p) });
      } catch (error) {
        throw mapContractError(error);
      }
    },
    rename: async (from, to) => {
      try {
        assertWritable();
        await fs.rename({ from: mapPath(from), to: mapPath(to) });
      } catch (error) {
        throw mapContractError(error);
      }
    },
    setattr: async (p, attr) => {
      try {
        assertWritable();
        if (attr.mode !== undefined) {
          await fs.chmod({ path: mapPath(p), mode: attr.mode });
        }
      } catch (error) {
        throw mapContractError(error);
      }
    },
    statfs: async () => {
      const info = await fs.statfs({ path: rootPrefix });

      return {
        bsize: info.blockSize,
        blocks: info.blocks,
        bfree: info.blocksFree,
        bavail: info.blocksAvailable,
        files: info.files,
        filesFree: info.filesFree,
      };
    },
  };
}

/**
 * Synchronises a host/guest handoff over a mounted 9p tree (`cache=readahead,metatimeout=1000`): flushes guest dirty state (`kernel.sync()`) and forces metadata/dentry revalidation inside the guest so neither writer observes stale cached entries.
 */
export async function synchronizeMountHandoff(
  kernel: Readonly<KernelHandle>,
  mountGuestPath: string,
  timeoutMs = DEFAULT_HANDOFF_SYNC_TIMEOUT_MS,
): Promise<void> {
  await kernel.sync({ timeout: timeoutMs });
  const normalized = resolveFrom("/", mountGuestPath);
  // Touching mount root attribute forces Linux v9fs to revalidate dentries instead of waiting metatimeout=1000ms.
  await kernel.exec("/bin/sh", [
    "-c",
    `sync && ls -la ${JSON.stringify(normalized)} >/dev/null 2>&1 || true`,
  ]);
}
