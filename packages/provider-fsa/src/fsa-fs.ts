/**
 * Async contract file system (`fs`) backed directly by a local `FileSystemDirectoryHandle`.
 */
import { providerError } from "providers-contract/errors.ts";
import { resolveFrom, segmentsOf } from "providers-contract/paths.ts";
import type { AsyncCapability } from "providers-contract/provider.ts";
import { Watches, type WatchEvent } from "providers-contract/watches.ts";
import { FsaDescriptorTable, isCodeError } from "./fsa-descriptors.ts";
import { blobLastModified, verifyPermission, type FsaDirectoryHandle } from "./fsa-handles.ts";
import {
  copyDirectoryTree,
  listHandleEntries,
  locateDirSegments,
  locateDiskEntry,
  measureDiskTree,
  readHandleBytes,
  truncateHandleBytes,
  writeHandleBytes,
  type DiskEntry,
} from "./fsa-io.ts";
import {
  BLOCK_SIZE,
  buildStatData,
  DEFAULT_BLOCKS,
  DEFAULT_DIR_MODE,
  DEFAULT_FILE_MODE,
  DEFAULT_FILES,
  FsaOverlay,
  normalizePosix,
  splitParent,
} from "./fsa-overlay.ts";

const TEMP_SUFFIX_LENGTH = 6;
const RADIX = 36;
const RANDOM_SLICE_START = 2;

/** Change notification matching `apps/browser`'s `PageSession`. */
export interface FsaFsChange {
  readonly paths: readonly string[];
}

/** Contract `fs` implementation over `FileSystemDirectoryHandle` plus change notifications. */
export interface FsaFileSystem extends AsyncCapability<"fs"> {
  readonly onChange: (listener: (change: FsaFsChange) => void) => () => void;
}

/** Options for constructing an {@link FsaFileSystem}. */
export interface CreateFsaFileSystemOptions {
  /** Skip permission probing when the caller already verified `"readwrite"`. */
  readonly skipPermissionCheck?: boolean;
}

/** Creates an `AsyncCapability<"fs">` reading and writing directly inside `rootHandle`. */
export function createFsaFileSystem(
  rootHandle: Readonly<FsaDirectoryHandle>,
  options: Readonly<CreateFsaFileSystemOptions> = {},
): FsaFileSystem {
  const overlay = new FsaOverlay();
  const descriptors = new FsaDescriptorTable(rootHandle, overlay);
  const watches = new Watches();
  const changeListeners = new Set<(change: FsaFsChange) => void>();
  let queue: Promise<void> = Promise.resolve();

  const serialize = async <T>(task: () => Promise<T>): Promise<T> => {
    const next = queue.then(task, task);
    queue = next.then(
      () => undefined,
      () => undefined,
    );

    return next;
  };

  const emitChanges = (events: readonly (readonly [WatchEvent, string])[]): void => {
    if (events.length === 0) return;
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const [event, path] of events) {
      const norm = normalizePosix(path);
      watches.deliver(event, norm);
      if (!seen.has(norm)) {
        seen.add(norm);
        unique.push(norm);
      }
    }
    for (const listener of changeListeners) {
      listener({ paths: unique });
    }
  };

  const ensurePermission = async (
    mode: "read" | "readwrite",
    syscall: string,
    path: string,
  ): Promise<void> => {
    if (options.skipPermissionCheck === true) return;
    const state = await verifyPermission(rootHandle, { mode, request: false });
    if (state !== "granted") {
      throw providerError("EACCES", syscall, { path });
    }
  };

  const statEntryOnDisk = async (logicalPath: string, backingPath: string, syscall: string) => {
    const entry = await locateDiskEntry(rootHandle, backingPath, syscall);
    const attrs = overlay.attrsFor(backingPath);
    const ino = overlay.inodeFor(logicalPath);
    if (entry.kind === "directory") {
      const now = Date.now();

      return buildStatData({
        type: "directory",
        ino,
        size: BLOCK_SIZE,
        mode: attrs?.mode ?? DEFAULT_DIR_MODE,
        nlink: overlay.nlinkFor(logicalPath, "directory"),
        atimeMs: attrs?.atimeMs ?? now,
        mtimeMs: attrs?.mtimeMs ?? now,
        ctimeMs: attrs?.ctimeMs ?? now,
        birthtimeMs: attrs?.birthtimeMs ?? now,
      });
    }
    const file = await entry.handle.getFile();
    const diskModified = blobLastModified(file) ?? Date.now();

    return buildStatData({
      type: "file",
      ino,
      size: file.size,
      mode: attrs?.mode ?? DEFAULT_FILE_MODE,
      nlink: overlay.nlinkFor(logicalPath, "file"),
      atimeMs: attrs?.atimeMs ?? diskModified,
      mtimeMs: attrs?.mtimeMs ?? diskModified,
      ctimeMs: attrs?.ctimeMs ?? diskModified,
      birthtimeMs: attrs?.birthtimeMs ?? diskModified,
    });
  };

  const upsertFile = async (
    params: Readonly<{
      path: string;
      data: Uint8Array;
      flag: "w" | "a" | "wx";
      mode: number;
    }>,
  ): Promise<readonly (readonly [WatchEvent, string])[]> => {
    const { path, data, flag, mode } = params;
    const resolvedParent = overlay.resolveParent(path, { syscall: "open" });
    if (resolvedParent.name === "") throw providerError("EISDIR", "open", { path });

    let logicalTarget = resolvedParent.logicalPath;
    if (overlay.symlinkAt(logicalTarget) !== undefined) {
      try {
        const followed = overlay.resolve(path, { follow: true, syscall: "open" });
        if (followed.kind === "entry") logicalTarget = followed.logicalPath;
      } catch (error) {
        if (!isCodeError(error, "ENOENT")) throw error;
      }
    }

    const backingTarget = overlay.backingPath(logicalTarget);
    const { parent: targetParentPath, name: targetName } = splitParent(backingTarget);
    if (targetName === "") throw providerError("EISDIR", "open", { path });
    const parentDir = await locateDirSegments(
      rootHandle,
      segmentsOf(targetParentPath),
      "open",
      path,
    );

    let existing: DiskEntry | undefined;
    try {
      existing = await locateDiskEntry(rootHandle, backingTarget, "open");
    } catch (error) {
      if (!isCodeError(error, "ENOENT")) throw error;
    }

    if (existing?.kind === "directory") throw providerError("EISDIR", "open", { path });
    if (existing !== undefined && flag === "wx") throw providerError("EEXIST", "open", { path });

    const created = existing === undefined;
    const fileHandle = await parentDir.getFileHandle(targetName, { create: true });
    await writeHandleBytes(fileHandle, data, flag === "a" && !created);
    overlay.recordWrite(logicalTarget, created ? mode : undefined);

    return created
      ? ([
          ["rename", path],
          ["change", path],
        ] as const)
      : ([["change", path]] as const);
  };

  const ensureDirAlong = async (
    params: Readonly<{
      segments: readonly string[];
      prefix: string;
      currentDir: Readonly<FsaDirectoryHandle>;
      recursive: boolean;
      mode: number;
      syscall: string;
      rawPath: string;
      events: (readonly [WatchEvent, string])[];
    }>,
  ): Promise<{ readonly made?: string }> => {
    const [head, ...tail] = params.segments;
    if (head === undefined) return {};
    const stepPath = params.prefix === "/" ? `/${head}` : `${params.prefix}/${head}`;
    const sym = overlay.symlinkAt(stepPath);
    if (sym !== undefined) {
      const rest = tail.length === 0 ? "" : `/${tail.join("/")}`;
      const { parent } = splitParent(stepPath);
      const nextFull = `${resolveFrom(parent, sym.target)}${rest}`;

      return ensureDirAlong({
        segments: segmentsOf(nextFull),
        prefix: "/",
        currentDir: rootHandle,
        recursive: params.recursive,
        mode: params.mode,
        syscall: params.syscall,
        rawPath: params.rawPath,
        events: params.events,
      });
    }
    const isLast = tail.length === 0;
    let existingEntry: DiskEntry | undefined;
    try {
      existingEntry = await locateDiskEntry(params.currentDir, `/${head}`, params.syscall);
    } catch (error) {
      if (!isCodeError(error, "ENOENT")) throw error;
    }

    if (existingEntry !== undefined) {
      if (isLast && !params.recursive) {
        throw providerError("EEXIST", params.syscall, { path: params.rawPath });
      }
      if (existingEntry.kind !== "directory") {
        throw providerError(isLast ? "EEXIST" : "ENOTDIR", params.syscall, {
          path: params.rawPath,
        });
      }
      if (isLast) return {};

      return ensureDirAlong({
        ...params,
        segments: tail,
        prefix: stepPath,
        currentDir: existingEntry.handle,
      });
    }

    if (!params.recursive && !isLast) {
      throw providerError("ENOENT", params.syscall, { path: params.rawPath });
    }
    const createdHandle = await params.currentDir.getDirectoryHandle(head, { create: true });
    overlay.recordWrite(stepPath, params.mode);
    params.events.push(["rename", stepPath]);
    if (isLast) return { made: stepPath };

    await ensureDirAlong({
      ...params,
      segments: tail,
      prefix: stepPath,
      currentDir: createdHandle,
    });

    return { made: stepPath };
  };

  const removeSingleFileOrLink = async (logicalPath: string, syscall: string): Promise<void> => {
    const sym = overlay.symlinkAt(logicalPath);
    if (sym !== undefined) {
      overlay.detach(logicalPath);

      return;
    }
    const backing = overlay.backingPath(logicalPath);
    const entry = await locateDiskEntry(rootHandle, backing, syscall);
    if (entry.kind === "directory") throw providerError("EISDIR", syscall, { path: logicalPath });
    const { migratePrimaryTo } = overlay.detach(logicalPath);
    if (migratePrimaryTo !== undefined) {
      const { parent: destParentPath, name: destName } = splitParent(migratePrimaryTo);
      const destParent = await locateDirSegments(
        rootHandle,
        segmentsOf(destParentPath),
        syscall,
        migratePrimaryTo,
      );
      const destFile = await destParent.getFileHandle(destName, { create: true });
      await writeHandleBytes(destFile, await readHandleBytes(entry.handle), false);
      descriptors.retargetBacking(backing, migratePrimaryTo);
    } else {
      await descriptors.snapshotOrphans(backing, entry.handle, statEntryOnDisk);
    }
    await entry.parent.removeEntry(entry.name, { recursive: false });
  };

  return {
    onChange: (listener) => {
      changeListeners.add(listener);

      return () => {
        changeListeners.delete(listener);
      };
    },

    stat: async ({ path, follow }) =>
      serialize(async () => {
        const syscall = follow ? "stat" : "lstat";
        await ensurePermission("read", syscall, path);
        const resolved = overlay.resolve(path, { follow, syscall });
        if (resolved.kind === "symlink") {
          const { symlink } = resolved;

          return buildStatData({
            type: "symlink",
            ino: symlink.ino,
            size: symlink.target.length,
            mode: symlink.mode,
            nlink: 1,
            atimeMs: symlink.atimeMs,
            mtimeMs: symlink.mtimeMs,
            ctimeMs: symlink.ctimeMs,
            birthtimeMs: symlink.birthtimeMs,
          });
        }

        return statEntryOnDisk(resolved.logicalPath, resolved.backingPath, syscall);
      }),

    readFile: async ({ path }) =>
      serialize(async () => {
        await ensurePermission("read", "open", path);
        const resolved = overlay.resolve(path, { follow: true, syscall: "open" });
        if (resolved.kind !== "entry") throw providerError("EINVAL", "open", { path });
        const entry = await locateDiskEntry(rootHandle, resolved.backingPath, "open");
        if (entry.kind === "directory") throw providerError("EISDIR", "open", { path });
        overlay.recordAccess(resolved.logicalPath);

        return readHandleBytes(entry.handle);
      }),

    writeFile: async ({ path, data, flag, mode }) => {
      await serialize(async () => {
        await ensurePermission("readwrite", "open", path);
        const events = await upsertFile({
          path,
          data,
          flag,
          mode: mode ?? DEFAULT_FILE_MODE,
        });
        emitChanges(events);
      });
    },

    readdir: async ({ path }) =>
      serialize(async () => {
        await ensurePermission("read", "scandir", path);
        const resolved = overlay.resolve(path, { follow: true, syscall: "scandir" });
        if (resolved.kind !== "entry") throw providerError("ENOTDIR", "scandir", { path });
        const entry = await locateDiskEntry(rootHandle, resolved.backingPath, "scandir");
        if (entry.kind !== "directory") throw providerError("ENOTDIR", "scandir", { path });
        const diskEntries = await listHandleEntries(entry.handle);
        const resultMap = new Map<string, "file" | "directory" | "symlink">();
        for (const [name, handle] of diskEntries) {
          resultMap.set(name, handle.kind);
        }
        for (const aliasName of overlay.aliasNamesInDir(resolved.logicalPath)) {
          resultMap.set(aliasName, "file");
        }
        for (const { name } of overlay.symlinksInDir(resolved.logicalPath)) {
          resultMap.set(name, "symlink");
        }

        return [...resultMap.entries()]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([name, type]) => ({ name, type }));
      }),

    mkdir: async ({ path, recursive, mode }) =>
      serialize(async () => {
        await ensurePermission("readwrite", "mkdir", path);
        const norm = normalizePosix(path);
        const parts = segmentsOf(norm);
        if (parts.length === 0) {
          if (!recursive) throw providerError("EEXIST", "mkdir", { path });

          return undefined;
        }
        const events: (readonly [WatchEvent, string])[] = [];
        const { made } = await ensureDirAlong({
          segments: parts,
          prefix: "/",
          currentDir: rootHandle,
          recursive,
          mode: mode ?? DEFAULT_DIR_MODE,
          syscall: "mkdir",
          rawPath: path,
          events,
        });
        emitChanges(events);

        return recursive ? made : undefined;
      }),

    rmdir: async ({ path }) => {
      await serialize(async () => {
        await ensurePermission("readwrite", "rmdir", path);
        const resolved = overlay.resolveParent(path, { syscall: "rmdir" });
        if (resolved.name === "") throw providerError("EBUSY", "rmdir", { path });
        if (overlay.symlinkAt(resolved.logicalPath) !== undefined) {
          throw providerError("ENOTDIR", "rmdir", { path });
        }
        const entry = await locateDiskEntry(rootHandle, resolved.logicalPath, "rmdir");
        if (entry.kind !== "directory") throw providerError("ENOTDIR", "rmdir", { path });
        const diskEntries = await listHandleEntries(entry.handle);
        if (
          diskEntries.length > 0 ||
          overlay.symlinksInDir(resolved.logicalPath).length > 0 ||
          overlay.aliasNamesInDir(resolved.logicalPath).length > 0
        ) {
          throw providerError("ENOTEMPTY", "rmdir", { path });
        }
        const parentDir = await locateDirSegments(
          rootHandle,
          segmentsOf(resolved.parentPath),
          "rmdir",
          path,
        );
        await parentDir.removeEntry(resolved.name, { recursive: false });
        overlay.detach(resolved.logicalPath);
        emitChanges([["rename", path]]);
      });
    },

    unlink: async ({ path }) => {
      await serialize(async () => {
        await ensurePermission("readwrite", "unlink", path);
        const resolved = overlay.resolveParent(path, { syscall: "unlink" });
        if (resolved.name === "") throw providerError("EISDIR", "unlink", { path });
        await removeSingleFileOrLink(resolved.logicalPath, "unlink");
        emitChanges([["rename", path]]);
      });
    },

    rm: async ({ path, recursive, force }) => {
      await serialize(async () => {
        await ensurePermission("readwrite", "rm", path);
        let target: ReturnType<FsaOverlay["resolve"]>;
        try {
          target = overlay.resolve(path, { follow: false, syscall: "rm" });
        } catch (error) {
          if (force) return;
          throw error;
        }
        if (target.kind === "symlink") {
          overlay.detach(target.path);
          emitChanges([["rename", path]]);

          return;
        }
        const { parentPath, name, logicalPath } = overlay.resolveParent(path, { syscall: "rm" });
        if (name === "") throw providerError("EBUSY", "rm", { path });
        if (
          overlay.hardLinkGroup(logicalPath) !== undefined &&
          logicalPath !== target.backingPath
        ) {
          await removeSingleFileOrLink(logicalPath, "rm");
          emitChanges([["rename", path]]);

          return;
        }
        let entry: DiskEntry;
        try {
          entry = await locateDiskEntry(rootHandle, target.backingPath, "rm");
        } catch (error) {
          if (force && isCodeError(error, "ENOENT")) return;
          throw error;
        }
        if (entry.kind === "directory" && !recursive) {
          throw providerError("EISDIR", "rm", { path });
        }
        if (entry.kind === "file") {
          await removeSingleFileOrLink(logicalPath, "rm");
          emitChanges([["rename", path]]);

          return;
        }
        const parentDir = await locateDirSegments(rootHandle, segmentsOf(parentPath), "rm", path);
        await parentDir.removeEntry(name, { recursive: true });
        overlay.detachSubtree(logicalPath);
        emitChanges([["rename", path]]);
      });
    },

    rename: async ({ from, to }) => {
      await serialize(async () => {
        await ensurePermission("readwrite", "rename", from);
        const srcParent = overlay.resolveParent(from, { syscall: "rename" });
        const dstParent = overlay.resolveParent(to, { syscall: "rename" });
        if (srcParent.name === "" || dstParent.name === "") {
          throw providerError("EBUSY", "rename", { path: from, dest: to });
        }
        const srcLogical = srcParent.logicalPath;
        const dstLogical = dstParent.logicalPath;
        if (srcLogical === dstLogical) {
          if (overlay.symlinkAt(srcLogical) !== undefined) return;
          await locateDiskEntry(rootHandle, overlay.backingPath(srcLogical), "rename");

          return;
        }

        const srcSymlink = overlay.symlinkAt(srcLogical);
        const srcEntry =
          srcSymlink !== undefined
            ? undefined
            : await locateDiskEntry(rootHandle, overlay.backingPath(srcLogical), "rename");

        if (srcEntry?.kind === "directory" && `${dstLogical}/`.startsWith(`${srcLogical}/`)) {
          throw providerError("EINVAL", "rename", { path: from, dest: to });
        }

        const dstParentDir = await locateDirSegments(
          rootHandle,
          segmentsOf(dstParent.parentPath),
          "rename",
          to,
        );

        let existingDest: DiskEntry | undefined;
        const dstSymlink = overlay.symlinkAt(dstLogical);
        if (dstSymlink === undefined) {
          try {
            existingDest = await locateDiskEntry(
              rootHandle,
              overlay.backingPath(dstLogical),
              "rename",
            );
          } catch (error) {
            if (!isCodeError(error, "ENOENT")) throw error;
          }
        }

        if (existingDest?.kind === "directory" && srcEntry?.kind !== "directory") {
          throw providerError("EISDIR", "rename", { path: from, dest: to });
        }
        if (
          srcEntry?.kind === "directory" &&
          existingDest !== undefined &&
          existingDest.kind !== "directory"
        ) {
          throw providerError("ENOTDIR", "rename", { path: from, dest: to });
        }
        if (existingDest?.kind === "directory") {
          const entries = await listHandleEntries(existingDest.handle);
          if (entries.length > 0 || overlay.symlinksInDir(dstLogical).length > 0) {
            throw providerError("ENOTEMPTY", "rename", { path: from, dest: to });
          }
          await dstParentDir.removeEntry(dstParent.name, { recursive: false });
          overlay.detach(dstLogical);
        } else if (existingDest?.kind === "file") {
          await removeSingleFileOrLink(dstLogical, "rename");
        } else if (dstSymlink !== undefined) {
          overlay.detach(dstLogical);
        }

        if (srcSymlink !== undefined) {
          overlay.renameSubtree(srcLogical, dstLogical);
        } else if (srcEntry?.kind === "file") {
          const isSecondaryAlias =
            overlay.hardLinkGroup(srcLogical) !== undefined &&
            overlay.backingPath(srcLogical) !== srcLogical;
          if (!isSecondaryAlias) {
            const bytes = await readHandleBytes(srcEntry.handle);
            const destFile = await dstParentDir.getFileHandle(dstParent.name, { create: true });
            await writeHandleBytes(destFile, bytes, false);
            await descriptors.snapshotOrphans(srcLogical, srcEntry.handle, statEntryOnDisk);
            await srcEntry.parent.removeEntry(srcEntry.name, { recursive: false });
          }
          overlay.renameSubtree(srcLogical, dstLogical);
          descriptors.retargetPrefix(srcLogical, dstLogical);
        } else if (srcEntry?.kind === "directory") {
          const destDir = await dstParentDir.getDirectoryHandle(dstParent.name, { create: true });
          await copyDirectoryTree(srcEntry.handle, destDir);
          const srcParentDir = await locateDirSegments(
            rootHandle,
            segmentsOf(srcParent.parentPath),
            "rename",
            from,
          );
          await srcParentDir.removeEntry(srcParent.name, { recursive: true });
          overlay.renameSubtree(srcLogical, dstLogical);
          descriptors.retargetPrefix(srcLogical, dstLogical);
        }

        emitChanges([
          ["rename", from],
          ["rename", to],
        ]);
      });
    },

    copyFile: async ({ from, to }) => {
      await serialize(async () => {
        await ensurePermission("readwrite", "copyfile", to);
        const resolved = overlay.resolve(from, { follow: true, syscall: "copyfile" });
        if (resolved.kind !== "entry") throw providerError("EINVAL", "copyfile", { path: from });
        const entry = await locateDiskEntry(rootHandle, resolved.backingPath, "copyfile");
        if (entry.kind === "directory") throw providerError("EISDIR", "copyfile", { path: from });
        const data = await readHandleBytes(entry.handle);
        const srcAttrs = overlay.attrsFor(resolved.logicalPath);
        const events = await upsertFile({
          path: to,
          data,
          flag: "w",
          mode: srcAttrs?.mode ?? DEFAULT_FILE_MODE,
        });
        emitChanges(events);
      });
    },

    symlink: async ({ target, path }) => {
      await serialize(async () => {
        await ensurePermission("readwrite", "symlink", path);
        const resolved = overlay.resolveParent(path, { syscall: "symlink" });
        if (resolved.name === "") throw providerError("EEXIST", "symlink", { path });
        await locateDirSegments(rootHandle, segmentsOf(resolved.parentPath), "symlink", path);
        if (overlay.symlinkAt(resolved.logicalPath) !== undefined) {
          throw providerError("EEXIST", "symlink", { path });
        }
        try {
          await locateDiskEntry(rootHandle, resolved.logicalPath, "symlink");
          throw providerError("EEXIST", "symlink", { path });
        } catch (error) {
          if (!isCodeError(error, "ENOENT")) throw error;
        }
        overlay.createSymlink(resolved.logicalPath, target);
        emitChanges([["rename", path]]);
      });
    },

    readlink: async ({ path }) =>
      serialize(async () => {
        await ensurePermission("read", "readlink", path);
        const resolved = overlay.resolve(path, { follow: false, syscall: "readlink" });
        if (resolved.kind !== "symlink") {
          await locateDiskEntry(rootHandle, resolved.backingPath, "readlink");
          throw providerError("EINVAL", "readlink", { path });
        }

        return resolved.symlink.target;
      }),

    realpath: async ({ path }) =>
      serialize(async () => {
        await ensurePermission("read", "realpath", path);
        const resolved = overlay.resolve(path, { follow: true, syscall: "realpath" });
        if (resolved.kind === "symlink") return resolved.path;
        await locateDiskEntry(rootHandle, resolved.backingPath, "realpath");

        return resolved.logicalPath;
      }),

    chmod: async ({ path, mode }) => {
      await serialize(async () => {
        await ensurePermission("readwrite", "chmod", path);
        const resolved = overlay.resolve(path, { follow: true, syscall: "chmod" });
        if (resolved.kind !== "entry") throw providerError("ENOENT", "chmod", { path });
        await locateDiskEntry(rootHandle, resolved.backingPath, "chmod");
        overlay.setMode(resolved.logicalPath, mode);
        emitChanges([["change", path]]);
      });
    },

    utimes: async ({ path, atimeMs, mtimeMs }) => {
      await serialize(async () => {
        await ensurePermission("readwrite", "utime", path);
        const resolved = overlay.resolve(path, { follow: true, syscall: "utime" });
        if (resolved.kind !== "entry") throw providerError("ENOENT", "utime", { path });
        await locateDiskEntry(rootHandle, resolved.backingPath, "utime");
        overlay.setTimes(resolved.logicalPath, { atimeMs, mtimeMs });
        emitChanges([["change", path]]);
      });
    },

    link: async ({ existing, path }) => {
      await serialize(async () => {
        await ensurePermission("readwrite", "link", path);
        const resolved = overlay.resolve(existing, { follow: false, syscall: "link" });
        if (resolved.kind === "entry") {
          const entry = await locateDiskEntry(rootHandle, resolved.backingPath, "link");
          if (entry.kind === "directory") {
            throw providerError("EPERM", "link", { path: existing, dest: path });
          }
        }
        const targetParent = overlay.resolveParent(path, { syscall: "link" });
        if (targetParent.name === "") {
          throw providerError("EEXIST", "link", { path: existing, dest: path });
        }
        await locateDirSegments(rootHandle, segmentsOf(targetParent.parentPath), "link", path);
        if (
          overlay.symlinkAt(targetParent.logicalPath) !== undefined ||
          overlay.hardLinkGroup(targetParent.logicalPath) !== undefined
        ) {
          throw providerError("EEXIST", "link", { path: existing, dest: path });
        }
        try {
          await locateDiskEntry(rootHandle, targetParent.logicalPath, "link");
          throw providerError("EEXIST", "link", { path: existing, dest: path });
        } catch (error) {
          if (!isCodeError(error, "ENOENT")) throw error;
        }
        if (resolved.kind === "symlink") {
          overlay.createSymlink(targetParent.logicalPath, resolved.symlink.target);
        } else {
          overlay.createHardLink(resolved.logicalPath, targetParent.logicalPath);
        }
        emitChanges([["rename", path]]);
      });
    },

    lutimes: async ({ path, atimeMs, mtimeMs }) => {
      await serialize(async () => {
        await ensurePermission("readwrite", "lutime", path);
        const resolved = overlay.resolve(path, { follow: false, syscall: "lutime" });
        if (resolved.kind === "symlink") {
          overlay.setTimes(resolved.path, { atimeMs, mtimeMs });
        } else {
          await locateDiskEntry(rootHandle, resolved.backingPath, "lutime");
          overlay.setTimes(resolved.logicalPath, { atimeMs, mtimeMs });
        }
        emitChanges([["change", path]]);
      });
    },

    statfs: async ({ path }) =>
      serialize(async () => {
        await ensurePermission("read", "statfs", path);
        const resolved = overlay.resolve(path, { follow: true, syscall: "statfs" });
        if (resolved.kind === "entry") {
          await locateDiskEntry(rootHandle, resolved.backingPath, "statfs");
        }
        const { bytes, nodes } = await measureDiskTree(rootHandle);
        const usedBlocks = Math.ceil(bytes / BLOCK_SIZE);

        return {
          blockSize: BLOCK_SIZE,
          blocks: DEFAULT_BLOCKS,
          blocksFree: Math.max(0, DEFAULT_BLOCKS - usedBlocks),
          blocksAvailable: Math.max(0, DEFAULT_BLOCKS - usedBlocks),
          files: DEFAULT_FILES,
          filesFree: Math.max(0, DEFAULT_FILES - nodes - 1),
        };
      }),

    truncate: async ({ path, length }) => {
      await serialize(async () => {
        await ensurePermission("readwrite", "open", path);
        const resolved = overlay.resolve(path, { follow: true, syscall: "open" });
        if (resolved.kind !== "entry") throw providerError("EINVAL", "open", { path });
        const entry = await locateDiskEntry(rootHandle, resolved.backingPath, "open");
        if (entry.kind !== "file") throw providerError("EISDIR", "open", { path });
        await truncateHandleBytes(entry.handle, length);
        overlay.recordWrite(resolved.logicalPath);
        emitChanges([["change", path]]);
      });
    },

    mkdtemp: async ({ prefix }) =>
      serialize(async () => {
        await ensurePermission("readwrite", "mkdtemp", prefix);
        const suffix = Math.random()
          .toString(RADIX)
          .slice(RANDOM_SLICE_START, RANDOM_SLICE_START + TEMP_SUFFIX_LENGTH)
          .padEnd(TEMP_SUFFIX_LENGTH, "0");
        const createdPath = resolveFrom("/", prefix + suffix);
        const events: (readonly [WatchEvent, string])[] = [];
        await ensureDirAlong({
          segments: segmentsOf(createdPath),
          prefix: "/",
          currentDir: rootHandle,
          recursive: true,
          mode: DEFAULT_DIR_MODE,
          syscall: "mkdtemp",
          rawPath: createdPath,
          events,
        });
        emitChanges(events);

        return createdPath;
      }),

    open: async ({ path, flags, mode }) =>
      serialize(async () =>
        descriptors.open({ path, flags, mode, ensurePermission, upsertFile, emitChanges }),
      ),

    close: async ({ fd }) =>
      serialize(async () => {
        await Promise.resolve();
        descriptors.close(fd);

        return undefined;
      }),

    read: async ({ fd, length, position }) =>
      serialize(async () => descriptors.read({ fd, length, position, ensurePermission })),

    write: async ({ fd, data, position }) =>
      serialize(async () =>
        descriptors.write({ fd, data, position, ensurePermission, emitChanges }),
      ),

    fstat: async ({ fd }) =>
      serialize(async () => descriptors.fstat({ fd, ensurePermission, statEntryOnDisk })),

    ftruncate: async ({ fd, length }) => {
      await serialize(async () =>
        descriptors.ftruncate({ fd, length, ensurePermission, emitChanges }),
      );
    },

    watch: async ({ path, recursive }) =>
      serialize(async () => {
        await ensurePermission("read", "watch", path);
        const resolved = overlay.resolve(path, { follow: true, syscall: "watch" });
        if (resolved.kind === "entry") {
          await locateDiskEntry(rootHandle, resolved.backingPath, "watch");
        }

        return {
          id: watches.start(
            resolved.kind === "entry" ? resolved.logicalPath : resolved.path,
            recursive,
          ),
        };
      }),

    changes: async ({ id, cursor }) => {
      await Promise.resolve();

      return watches.read(id, cursor);
    },

    unwatch: async ({ id }) => {
      await Promise.resolve();
      watches.end(id);

      return undefined;
    },
  };
}
