/**
 * Low-level `FileSystemDirectoryHandle` traversal, byte-range read/write, and recursive tree copy helpers for `provider-fsa`.
 */
import { providerError } from "providers-contract/errors.ts";
import { segmentsOf } from "providers-contract/paths.ts";
import {
  errorNameOf,
  isNotFoundError,
  isPermissionError,
  ownedBytes,
  type FsaDirectoryHandle,
  type FsaFileHandle,
} from "./fsa-handles.ts";

/** Discriminated handle lookup result for an existing entry inside a directory handle tree. */
export type DiskEntry =
  | Readonly<{ kind: "directory"; handle: FsaDirectoryHandle }>
  | Readonly<{
      kind: "file";
      handle: FsaFileHandle;
      parent: FsaDirectoryHandle;
      name: string;
    }>;

/** Maps DOMException failures from Web File System APIs into POSIX `ProviderError` values. */
export function mapDomError(
  error: unknown,
  syscall: string,
  paths: Readonly<{ path: string; dest?: string }>,
): Error {
  const opts =
    paths.dest === undefined ? { path: paths.path } : { path: paths.path, dest: paths.dest };
  if (isNotFoundError(error)) return providerError("ENOENT", syscall, opts);
  if (isPermissionError(error)) return providerError("EACCES", syscall, opts);
  const name = errorNameOf(error);
  if (name === "TypeMismatchError") return providerError("ENOTDIR", syscall, opts);
  if (name === "InvalidModificationError") return providerError("ENOTEMPTY", syscall, opts);
  if (error instanceof Error) return providerError("EIO", syscall, opts);

  return providerError("EIO", syscall, opts);
}

/** Walks `segments` sequentially under `root` to obtain an existing directory handle. */
export async function locateDirSegments(
  root: Readonly<FsaDirectoryHandle>,
  segments: readonly string[],
  syscall: string,
  rawPath: string,
): Promise<FsaDirectoryHandle> {
  const [head, ...tail] = segments;
  if (head === undefined) return root;
  let next: FsaDirectoryHandle;
  try {
    next = await root.getDirectoryHandle(head, { create: false });
  } catch (error) {
    throw mapDomError(error, syscall, { path: rawPath });
  }

  return locateDirSegments(next, tail, syscall, rawPath);
}

/** Locates an existing file or directory at POSIX `path` under `root`. */
export async function locateDiskEntry(
  root: Readonly<FsaDirectoryHandle>,
  path: string,
  syscall: string,
): Promise<DiskEntry> {
  const parts = segmentsOf(path);
  if (parts.length === 0) return { kind: "directory", handle: root };
  const parentSegments = parts.slice(0, -1);
  const name = parts[parts.length - 1] ?? "";
  const parent = await locateDirSegments(root, parentSegments, syscall, path);
  try {
    const fileHandle = await parent.getFileHandle(name, { create: false });

    return { kind: "file", handle: fileHandle, parent, name };
  } catch (fileError) {
    if (errorNameOf(fileError) !== "TypeMismatchError" && !isNotFoundError(fileError)) {
      throw mapDomError(fileError, syscall, { path });
    }
    try {
      const dirHandle = await parent.getDirectoryHandle(name, { create: false });

      return { kind: "directory", handle: dirHandle };
    } catch (dirError) {
      throw mapDomError(dirError, syscall, { path });
    }
  }
}

/** Lists all immediate entries of `dir` without awaiting inside loop bodies. */
export async function listHandleEntries(
  dir: Readonly<FsaDirectoryHandle>,
): Promise<(readonly [string, FsaFileHandle | FsaDirectoryHandle])[]> {
  const items: (readonly [string, FsaFileHandle | FsaDirectoryHandle])[] = [];
  for await (const pair of dir.entries()) {
    items.push(pair);
  }

  return items;
}

/** Reads every byte of `fileHandle`. */
export async function readHandleBytes(
  fileHandle: Readonly<FsaFileHandle>,
): Promise<Uint8Array<ArrayBuffer>> {
  const blob = await fileHandle.getFile();

  return new Uint8Array(await blob.arrayBuffer());
}

/** Replaces or appends `data` in `fileHandle`. */
export async function writeHandleBytes(
  fileHandle: Readonly<FsaFileHandle>,
  data: Uint8Array,
  append: boolean,
): Promise<void> {
  const payload = ownedBytes(data);
  if (append) {
    const existing = await fileHandle.getFile();
    const writable = await fileHandle.createWritable({ keepExistingData: true });
    if (payload.byteLength > 0) {
      await writable.write({ type: "write", position: existing.size, data: payload });
    }
    await writable.close();

    return;
  }
  const writable = await fileHandle.createWritable({ keepExistingData: false });
  if (payload.byteLength > 0) {
    await writable.write(payload);
  }
  await writable.close();
}

/** Reads `length` bytes starting at `position` from `fileHandle`. */
export async function readHandleRange(
  fileHandle: Readonly<FsaFileHandle>,
  position: number,
  length: number,
): Promise<Uint8Array<ArrayBuffer>> {
  if (length <= 0) return new Uint8Array(0);
  const blob = await fileHandle.getFile();
  if (position >= blob.size) return new Uint8Array(0);
  const end = Math.min(blob.size, position + length);

  return new Uint8Array(await blob.slice(position, end).arrayBuffer());
}

/** Writes `data` at `position` in `fileHandle`, zero-filling any gap past EOF. */
export async function writeHandleRange(
  fileHandle: Readonly<FsaFileHandle>,
  position: number,
  data: Uint8Array,
): Promise<number> {
  const payload = ownedBytes(data);
  const existing = await fileHandle.getFile();
  const writable = await fileHandle.createWritable({ keepExistingData: true });
  if (position > existing.size) {
    await writable.write({
      type: "write",
      position: existing.size,
      data: new Uint8Array(position - existing.size),
    });
  }
  if (payload.byteLength > 0) {
    await writable.write({ type: "write", position, data: payload });
  }
  await writable.close();

  return payload.byteLength;
}

/** Resizes `fileHandle` to `length` bytes, padding with zeroes when extending. */
export async function truncateHandleBytes(
  fileHandle: Readonly<FsaFileHandle>,
  length: number,
): Promise<void> {
  const writable = await fileHandle.createWritable({ keepExistingData: true });
  if (typeof writable.truncate === "function") {
    await writable.truncate(length);
  } else {
    const current = await readHandleBytes(fileHandle);
    const next = new Uint8Array(length);
    next.set(current.subarray(0, length));
    await writable.write(next);
  }
  await writable.close();
}

/** Copies every file and subdirectory under `source` into `dest`. */
export async function copyDirectoryTree(
  source: Readonly<FsaDirectoryHandle>,
  dest: Readonly<FsaDirectoryHandle>,
): Promise<void> {
  const entries = await listHandleEntries(source);
  await Promise.all(
    entries.map(async ([name, entry]) => {
      if (entry.kind === "file") {
        const destFile = await dest.getFileHandle(name, { create: true });
        await writeHandleBytes(destFile, await readHandleBytes(entry), false);

        return;
      }
      const nextDest = await dest.getDirectoryHandle(name, { create: true });
      await copyDirectoryTree(entry, nextDest);
    }),
  );
}

/** Totals bytes and entries below `dir` recursively. */
export async function measureDiskTree(
  dir: Readonly<FsaDirectoryHandle>,
): Promise<{ readonly bytes: number; readonly nodes: number }> {
  const entries = await listHandleEntries(dir);
  const subCounts = await Promise.all(
    entries.map(async ([, entry]) => {
      if (entry.kind === "file") {
        const blob = await entry.getFile();

        return { bytes: blob.size, nodes: 1 };
      }
      const childStats = await measureDiskTree(entry);

      return { bytes: childStats.bytes, nodes: childStats.nodes + 1 };
    }),
  );

  return subCounts.reduce(
    (acc, item) => ({ bytes: acc.bytes + item.bytes, nodes: acc.nodes + item.nodes }),
    { bytes: 0, nodes: 0 },
  );
}
