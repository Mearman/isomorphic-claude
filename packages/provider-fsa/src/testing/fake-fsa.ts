/**
 * In-memory fake `FileSystemDirectoryHandle`, `FileSystemFileHandle`, and `showDirectoryPicker` implementation with controllable `readwrite` permission state for testing `provider-fsa`.
 */
import type {
  FsaDirectoryHandle,
  FsaFileHandle,
  FsaPermissionMode,
  FsaPermissionState,
  FsaWritableStream,
  FsaWriteChunk,
} from "../fsa-handles.ts";

interface FakeFsaDir {
  readonly kind: "directory";
  readonly entries: Map<string, FakeFsaDir | FakeFsaFile>;
}

class FakeFsaFile {
  readonly kind = "file" as const;

  data: Uint8Array<ArrayBuffer> = new Uint8Array(0);

  lastModified: number = Date.now();

  setBytes(next: Uint8Array<ArrayBuffer>, timestamp = Date.now()): void {
    this.data = next;
    this.lastModified = timestamp;
  }
}

/** Mutable fake local directory backing `FsaDirectoryHandle` with live permission and external-write simulation. */
export interface FakeFsaVolume {
  readonly handle: FsaDirectoryHandle;
  readonly setPermission: (state: FsaPermissionState, mode?: FsaPermissionMode) => void;
  readonly setPromptResult: (nextState: FsaPermissionState) => void;
  readonly writeExternalFile: (relativePath: string, text: string) => void;
  readonly readExternalFile: (relativePath: string) => string | undefined;
  readonly listRootNames: () => string[];
}

function domError(name: string, message: string): Error {
  const err = new Error(message);
  err.name = name;

  return err;
}

function writeSlice(
  current: Uint8Array,
  position: number,
  payload: Uint8Array,
): Uint8Array<ArrayBuffer> {
  const next = new Uint8Array(Math.max(current.byteLength, position + payload.byteLength));
  next.set(current);
  next.set(payload, position);

  return next;
}

function truncateBytes(current: Uint8Array, size: number): Uint8Array<ArrayBuffer> {
  const next = new Uint8Array(size);
  next.set(current.subarray(0, size));

  return next;
}

/** Creates an isolated fake local directory handle suitable for both `createFsaFileSystem` and IndexedDB structured-clone tests. */
export function createFakeFsaVolume(
  options: Readonly<{ name?: string; initialPermission?: FsaPermissionState }> = {},
): FakeFsaVolume {
  const { name = "project-root", initialPermission = "granted" } = options;
  const root: FakeFsaDir = { kind: "directory", entries: new Map() };
  let readPerm: FsaPermissionState = initialPermission;
  let writePerm: FsaPermissionState = initialPermission;
  let promptResult: FsaPermissionState = "granted";

  const currentPerm = (mode: FsaPermissionMode = "readwrite"): FsaPermissionState =>
    mode === "read" ? (writePerm === "granted" ? "granted" : readPerm) : writePerm;

  const assertPerm = (mode: FsaPermissionMode): void => {
    if (currentPerm(mode) !== "granted") {
      throw domError("NotAllowedError", `${mode} permission not granted`);
    }
  };

  const permissionMethods = {
    queryPermission: async (opts?: Readonly<{ mode?: FsaPermissionMode }>) => {
      await Promise.resolve();

      return currentPerm(opts?.mode ?? "readwrite");
    },
    requestPermission: async (opts?: Readonly<{ mode?: FsaPermissionMode }>) => {
      await Promise.resolve();
      const mode = opts?.mode ?? "readwrite";
      if (mode === "read") {
        readPerm = promptResult;
      } else {
        writePerm = promptResult;
        if (promptResult === "granted") readPerm = "granted";
      }

      return currentPerm(mode);
    },
  };

  const makeFile = (entryName: string, file: FakeFsaFile): FsaFileHandle => ({
    kind: "file",
    name: entryName,
    ...permissionMethods,
    getFile: async () => {
      await Promise.resolve();
      assertPerm("read");

      return new File([new Uint8Array(file.data)], entryName, { lastModified: file.lastModified });
    },
    createWritable: async (opts) => {
      await Promise.resolve();
      assertPerm("readwrite");
      let staging = opts?.keepExistingData === true ? new Uint8Array(file.data) : new Uint8Array(0);
      let closed = false;

      const stream: FsaWritableStream = {
        write: async (chunk: FsaWriteChunk) => {
          await Promise.resolve();
          if (closed) throw domError("InvalidStateError", "stream is closed");
          if (chunk instanceof Uint8Array) {
            staging = writeSlice(staging, 0, chunk);

            return;
          }
          staging = writeSlice(staging, chunk.position ?? 0, chunk.data);
        },
        truncate: async (size) => {
          await Promise.resolve();
          if (closed) throw domError("InvalidStateError", "stream is closed");
          staging = truncateBytes(staging, size);
        },
        close: async () => {
          await Promise.resolve();
          if (closed) return;
          closed = true;
          file.setBytes(staging);
        },
      };

      return stream;
    },
  });

  const makeDir = (entryName: string, dir: Readonly<FakeFsaDir>): FsaDirectoryHandle => ({
    kind: "directory",
    name: entryName,
    ...permissionMethods,
    getDirectoryHandle: async (childName, opts) => {
      await Promise.resolve();
      assertPerm(opts?.create === true ? "readwrite" : "read");
      const existing = dir.entries.get(childName);
      if (existing === undefined) {
        if (opts?.create !== true) throw domError("NotFoundError", `${childName} not found`);
        const created: FakeFsaDir = { kind: "directory", entries: new Map() };
        dir.entries.set(childName, created);

        return makeDir(childName, created);
      }
      if (existing.kind !== "directory") {
        throw domError("TypeMismatchError", `${childName} is not a directory`);
      }

      return makeDir(childName, existing);
    },
    getFileHandle: async (childName, opts) => {
      await Promise.resolve();
      assertPerm(opts?.create === true ? "readwrite" : "read");
      const existing = dir.entries.get(childName);
      if (existing === undefined) {
        if (opts?.create !== true) throw domError("NotFoundError", `${childName} not found`);
        const created = new FakeFsaFile();
        dir.entries.set(childName, created);

        return makeFile(childName, created);
      }
      if (existing.kind !== "file") {
        throw domError("TypeMismatchError", `${childName} is not a file`);
      }

      return makeFile(childName, existing);
    },
    removeEntry: async (childName, opts) => {
      await Promise.resolve();
      assertPerm("readwrite");
      const existing = dir.entries.get(childName);
      if (existing === undefined) throw domError("NotFoundError", `${childName} not found`);
      if (existing.kind === "directory" && existing.entries.size > 0 && opts?.recursive !== true) {
        throw domError("InvalidModificationError", `${childName} is not empty`);
      }
      dir.entries.delete(childName);
    },
    entries: async function* () {
      await Promise.resolve();
      assertPerm("read");
      for (const [childName, entry] of dir.entries.entries()) {
        yield entry.kind === "directory"
          ? ([childName, makeDir(childName, entry)] as const)
          : ([childName, makeFile(childName, entry)] as const);
      }
    },
  });

  const handle = makeDir(name, root);

  return {
    handle,
    setPermission: (state, mode = "readwrite") => {
      if (mode === "read") {
        readPerm = state;
      } else {
        writePerm = state;
        if (state === "granted") readPerm = "granted";
      }
    },
    setPromptResult: (nextState) => {
      promptResult = nextState;
    },
    writeExternalFile: (relativePath, text) => {
      const parts = relativePath.split("/").filter((part) => part !== "");
      const fileName = parts.pop();
      if (fileName === undefined) return;
      let cursor = root;
      for (const part of parts) {
        const existing = cursor.entries.get(part);
        if (existing?.kind === "directory") {
          cursor = existing;
        } else {
          const nextDir: FakeFsaDir = { kind: "directory", entries: new Map() };
          cursor.entries.set(part, nextDir);
          cursor = nextDir;
        }
      }
      const existingFile = cursor.entries.get(fileName);
      const target = existingFile instanceof FakeFsaFile ? existingFile : new FakeFsaFile();
      cursor.entries.set(fileName, target);
      target.setBytes(new TextEncoder().encode(text));
    },
    readExternalFile: (relativePath) => {
      const parts = relativePath.split("/").filter((part) => part !== "");
      const fileName = parts.pop();
      if (fileName === undefined) return undefined;
      let cursor = root;
      for (const part of parts) {
        const existing = cursor.entries.get(part);
        if (existing?.kind !== "directory") return undefined;
        cursor = existing;
      }
      const found = cursor.entries.get(fileName);

      return found instanceof FakeFsaFile ? new TextDecoder().decode(found.data) : undefined;
    },
    listRootNames: () => [...root.entries.keys()].sort(),
  };
}
