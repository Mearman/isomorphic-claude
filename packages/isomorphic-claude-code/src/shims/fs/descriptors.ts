/**
 * The file descriptor table of the `fs` shim: 0 to 2 are the console, opened files hold a node and a position.
 */
import { mkErr, now, decoder } from "./tree.ts";
import type { DirNode, FileNode } from "./tree.ts";

const FIRST_FD = 3;
const STDOUT_FD = 1;
const STDERR_FD = 2;

/** An open file: its node, the read position, whether writes append, and the path it was opened by. */
export interface OpenFile {
  node: FileNode | DirNode;
  pos: number;
  append: boolean;
  path: string;
}

const fds = new Map<number, OpenFile>();
let nextFd = FIRST_FD;

/** Registers an open file and returns its descriptor. */
export function openDescriptor(file: OpenFile): number {
  fds.set(nextFd, file);

  return nextFd++;
}

/** Releases a descriptor. */
export function closeDescriptor(fd: number): void {
  fds.delete(fd);
}

/** The open file behind a descriptor, or an EBADF error. */
export function fdGet(fd: number): OpenFile {
  const file = fds.get(fd);
  if (!file) throw mkErr("EBADF", "read", String(fd));

  return file;
}

/** The bytes of an open descriptor's file; a directory fails with EISDIR. */
export function fdRead(fd: number): Uint8Array {
  const file = fdGet(fd);
  if (file.node.type === "dir") throw mkErr("EISDIR", "read", file.path);

  return file.node.data;
}

/** Writes bytes into the open file that `resolve` yields, at its position (or at the end for an append file). */
function writeToFile(resolve: () => OpenFile, bytes: Uint8Array): void {
  const file = resolve();
  if (file.node.type !== "file") throw mkErr("EISDIR", "write", file.path);
  const previous = file.node.data;
  const at = file.append ? previous.length : file.pos;
  const merged = new Uint8Array(Math.max(previous.length, at + bytes.length));
  merged.set(previous);
  merged.set(bytes, at);
  file.node.data = merged;
  file.pos = at + bytes.length;
  file.node.mtimeMs = now();
}

/** Writes bytes at the descriptor's position (or at the end for an append descriptor); descriptors 1 and 2 write to the process's output streams. */
export function fdWrite(fd: number, bytes: Uint8Array): void {
  if (fd === STDOUT_FD || fd === STDERR_FD) {
    (fd === STDOUT_FD ? globalThis.process.stdout : globalThis.process.stderr).write(
      decoder.decode(bytes),
    );

    return;
  }
  writeToFile(() => fdGet(fd), bytes);
}

/** A writer onto the file behind a descriptor that keeps working after the descriptor is closed, as a child process's inherited copy of a descriptor does. An unopened descriptor fails with EBADF now. */
export function fdDuplicateWriter(fd: number): (bytes: Uint8Array) => void {
  if (fd === STDOUT_FD || fd === STDERR_FD) {
    return (bytes) => {
      fdWrite(fd, bytes);
    };
  }
  const file = fdGet(fd);

  return (bytes) => {
    writeToFile(() => file, bytes);
  };
}
