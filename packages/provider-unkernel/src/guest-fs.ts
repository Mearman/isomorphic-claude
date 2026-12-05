/**
 * Full `providers-contract` `AsyncCapability<"fs">` implemented inside Unkernel Linux 7.x over one persistent `vm.spawn('/bin/sh', ...)` vsock pipe so workspace mutations never lag behind 9p `metatimeout=1000`.
 */
import { isProviderError, providerError } from "providers-contract/errors.ts";
import type { StatData } from "providers-contract/operations.ts";
import { resolveFrom } from "providers-contract/paths.ts";
import type { AsyncCapability, ResponseOf } from "providers-contract/provider.ts";
import { Watches } from "providers-contract/watches.ts";
import type { KernelHandle, Subprocess } from "unkernel/web";
import {
  decodeBase64,
  decodeUtf8Base64,
  encodeBase64,
  encodeUtf8Base64,
  mapGuestErrno,
  parseStatfsOutput,
  parseStatOutput,
} from "./guest-codec.ts";
import { GUEST_FS_SCRIPT } from "./guest-fs-script.ts";

const DECODER = new TextDecoder();
const ENCODER = new TextEncoder();
const DEFAULT_CHUNK_BYTES = 24_576;
const OCTAL_RADIX = 8;
const MODE_OCTAL_DIGITS = 3;
const PERM_MASK = 0o7777;
const DEFAULT_FILE_MODE = 0o644;
const MS_PER_SECOND = 1000;
const DECIMAL_RADIX = 10;
const RES_PREFIX = "__UNK_RES__ ";

type DirEntry = ResponseOf<"fs", "readdir">[number];

interface OpenFd {
  readonly path: string;
  readonly read: boolean;
  readonly write: boolean;
  readonly append: boolean;
  position: number;
  buffer: Uint8Array<ArrayBuffer>;
  stat: StatData;
  unlinked: boolean;
}

/** Contract `fs` instance backed by a live Unkernel guest plus cleanup hook. */
export interface GuestFileSystem {
  readonly fs: AsyncCapability<"fs">;
  readonly dispose: () => Promise<void>;
}

const GUEST_FS_SCRIPT_PATH = "/tmp/.unk_gfs.sh";

/** Creates an `AsyncCapability<"fs">` implemented directly inside Unkernel Linux 7.x over a persistent vsock shell pipe. */
export async function createGuestFileSystem(
  kernel: Readonly<KernelHandle>,
): Promise<GuestFileSystem> {
  const watches = new Watches();
  const fds = new Map<string, OpenFd>();
  let nextFd = 1;
  let nextSeq = 1;
  let lineBuffer = "";
  let queue: Promise<void> = Promise.resolve();
  let disposed = false;

  // Materialise the RPC loop script cleanly to a file so busybox `sh` reads the loop from a script FD rather than competing with RPC requests on stdin.
  const install = await kernel.exec("/bin/sh", ["-c", `cat > ${GUEST_FS_SCRIPT_PATH}`], {
    cwd: "/",
    input: `${GUEST_FS_SCRIPT}\n`,
  });
  if (install.exitCode !== 0) {
    throw providerError("EIO", `guest-fs bootstrap failed: ${install.stderr}`);
  }

  const proc: Subprocess = await kernel.spawn("/bin/sh", [GUEST_FS_SCRIPT_PATH], {
    pty: false,
    cwd: "/",
  });
  const writer = proc.stdin.getWriter();
  const reader = proc.stdout.getReader();
  void proc.stderr.cancel().catch(() => undefined);

  const readReplyLine = async (expectedSeq: string): Promise<{ ok: boolean; b64: string }> => {
    const step = async (): Promise<{ ok: boolean; b64: string }> => {
      const nl = lineBuffer.indexOf("\n");
      if (nl >= 0) {
        const rawLine = lineBuffer.slice(0, nl).replace(/\r$/u, "");
        lineBuffer = lineBuffer.slice(nl + 1);
        if (rawLine.startsWith(RES_PREFIX)) {
          const rest = rawLine.slice(RES_PREFIX.length);
          const firstSpace = rest.indexOf(" ");
          const secondSpace = rest.indexOf(" ", firstSpace + 1);
          const seq = firstSpace >= 0 ? rest.slice(0, firstSpace) : "";
          const status =
            firstSpace >= 0 && secondSpace >= 0 ? rest.slice(firstSpace + 1, secondSpace) : "";
          const b64 = secondSpace >= 0 ? rest.slice(secondSpace + 1) : "";
          if (seq === expectedSeq) {
            return { ok: status === "OK", b64 };
          }
        }

        return await step();
      }
      const chunk = await reader.read();
      if (chunk.done) {
        throw providerError("EIO", "guest-fs", { path: "/" });
      }
      lineBuffer += DECODER.decode(chunk.value, { stream: true });

      return await step();
    };

    return step();
  };

  const runRpc = async (
    line: string,
    expectedSeq: string,
    syscall: string,
    targetPath?: string,
  ): Promise<string> => {
    const task = async (): Promise<string> => {
      if (disposed)
        throw providerError("EIO", syscall, targetPath === undefined ? {} : { path: targetPath });
      await writer.write(ENCODER.encode(`${line}\n`));
      const reply = await readReplyLine(expectedSeq);
      if (!reply.ok) {
        throw mapGuestErrno(decodeUtf8Base64(reply.b64), syscall, targetPath);
      }

      return reply.b64;
    };
    const next = queue.then(task, task);
    queue = next.then(
      () => undefined,
      () => undefined,
    );

    return next;
  };

  const callOp = async (
    op: string,
    args: readonly string[],
    syscall: string,
    targetPath?: string,
  ): Promise<string> => {
    const seq = String(nextSeq++);

    return runRpc(["__req", seq, op, ...args].join(" "), seq, syscall, targetPath);
  };

  const writeBytesViaChunks = async (
    absPath: string,
    data: Readonly<Uint8Array>,
    flag: "w" | "a" | "wx",
    modeOctal: string,
  ): Promise<void> => {
    const seq = String(nextSeq++);
    const sendTask = async (): Promise<void> => {
      if (disposed) throw providerError("EIO", "writeFile", { path: absPath });
      await writer.write(ENCODER.encode(`__chunk_begin ${seq}\n`));
      const beginReply = await readReplyLine(seq);
      if (!beginReply.ok)
        throw mapGuestErrno(decodeUtf8Base64(beginReply.b64), "writeFile", absPath);

      const sendChunk = async (offset: number): Promise<void> => {
        if (offset >= data.byteLength) return;
        const slice = data.subarray(
          offset,
          Math.min(data.byteLength, offset + DEFAULT_CHUNK_BYTES),
        );
        await writer.write(ENCODER.encode(`__chunk_data ${seq} ${encodeBase64(slice)}\n`));
        const chunkReply = await readReplyLine(seq);
        if (!chunkReply.ok) {
          throw mapGuestErrno(decodeUtf8Base64(chunkReply.b64), "writeFile", absPath);
        }
        await sendChunk(offset + DEFAULT_CHUNK_BYTES);
      };

      await sendChunk(0);
      await writer.write(
        ENCODER.encode(
          `__req ${seq} writeFile ${encodeUtf8Base64(absPath)} ${flag} ${modeOctal}\n`,
        ),
      );
      const reply = await readReplyLine(seq);
      if (!reply.ok) {
        throw mapGuestErrno(decodeUtf8Base64(reply.b64), "writeFile", absPath);
      }
    };
    const next = queue.then(sendTask, sendTask);
    queue = next.then(
      () => undefined,
      () => undefined,
    );

    return next;
  };

  const norm = (raw: string): string => resolveFrom("/", raw);

  const statImpl = async (targetPath: string, follow: boolean): Promise<StatData> => {
    const abs = norm(targetPath);
    const b64 = await callOp("stat", [encodeUtf8Base64(abs), follow ? "1" : "0"], "stat", abs);

    return parseStatOutput(decodeUtf8Base64(b64));
  };

  const readFileImpl = async (targetPath: string): Promise<Uint8Array<ArrayBuffer>> => {
    const abs = norm(targetPath);
    const b64 = await callOp("readFile", [encodeUtf8Base64(abs)], "readFile", abs);

    return decodeBase64(b64);
  };

  const writeFileImpl = async (
    targetPath: string,
    data: Readonly<Uint8Array>,
    flag: "w" | "a" | "wx",
    mode?: number,
  ): Promise<undefined> => {
    const abs = norm(targetPath);
    let existed = false;
    try {
      await statImpl(abs, false);
      existed = true;
    } catch (error) {
      if (!isProviderError(error) || error.data.code !== "ENOENT") throw error;
    }
    const modeOctal =
      mode === undefined
        ? ""
        : (mode & PERM_MASK).toString(OCTAL_RADIX).padStart(MODE_OCTAL_DIGITS, "0");
    await writeBytesViaChunks(abs, data, flag, modeOctal);
    if (!existed) watches.deliver("rename", abs);
    watches.deliver("change", abs);

    return undefined;
  };

  const fdEntryOf = (fd: number, syscall: string): OpenFd => {
    const entry = fds.get(String(fd));
    if (entry === undefined) throw providerError("EBADF", syscall);

    return entry;
  };

  const fs: AsyncCapability<"fs"> = {
    stat: async ({ path, follow }) => statImpl(path, follow),
    readFile: async ({ path }) => readFileImpl(path),
    writeFile: async ({ path, data, flag, mode }) => writeFileImpl(path, data, flag, mode),
    readdir: async ({ path }) => {
      const abs = norm(path);
      const b64 = await callOp("readdir", [encodeUtf8Base64(abs)], "readdir", abs);
      const text = decodeUtf8Base64(b64);
      const entries: DirEntry[] = [];
      for (const line of text.split("\n")) {
        if (line === "") continue;
        const kind = line.slice(0, 1);
        const nameB64 = line.slice(2);
        const type: DirEntry["type"] =
          kind === "D" ? "directory" : kind === "L" ? "symlink" : "file";
        entries.push({ name: decodeUtf8Base64(nameB64), type });
      }

      return entries;
    },
    mkdir: async ({ path, recursive, mode }) => {
      const abs = norm(path);
      const modeOctal =
        mode === undefined
          ? ""
          : (mode & PERM_MASK).toString(OCTAL_RADIX).padStart(MODE_OCTAL_DIGITS, "0");
      const b64 = await callOp(
        "mkdir",
        [encodeUtf8Base64(abs), recursive ? "1" : "0", modeOctal],
        "mkdir",
        abs,
      );
      const firstCreated = decodeUtf8Base64(b64);
      if (!recursive || firstCreated !== "") {
        watches.deliver("rename", firstCreated === "" ? abs : firstCreated);
      }

      return firstCreated === "" ? undefined : firstCreated;
    },
    rmdir: async ({ path }) => {
      const abs = norm(path);
      await callOp("rmdir", [encodeUtf8Base64(abs)], "rmdir", abs);
      watches.deliver("rename", abs);

      return undefined;
    },
    unlink: async ({ path }) => {
      const abs = norm(path);
      await callOp("unlink", [encodeUtf8Base64(abs)], "unlink", abs);
      for (const entry of fds.values()) {
        if (entry.path === abs) entry.unlinked = true;
      }
      watches.deliver("rename", abs);

      return undefined;
    },
    rm: async ({ path, recursive, force }) => {
      const abs = norm(path);
      await callOp(
        "rm",
        [encodeUtf8Base64(abs), recursive ? "1" : "0", force ? "1" : "0"],
        "rm",
        abs,
      );
      watches.deliver("rename", abs);

      return undefined;
    },
    rename: async ({ from, to }) => {
      const absFrom = norm(from);
      const absTo = norm(to);
      await callOp(
        "rename",
        [encodeUtf8Base64(absFrom), encodeUtf8Base64(absTo)],
        "rename",
        absFrom,
      );
      watches.deliver("rename", absFrom);
      watches.deliver("rename", absTo);

      return undefined;
    },
    copyFile: async ({ from, to }) => {
      const absFrom = norm(from);
      const absTo = norm(to);
      await callOp(
        "copyFile",
        [encodeUtf8Base64(absFrom), encodeUtf8Base64(absTo)],
        "copyFile",
        absTo,
      );
      watches.deliver("rename", absTo);
      watches.deliver("change", absTo);

      return undefined;
    },
    symlink: async ({ target, path }) => {
      const abs = norm(path);
      await callOp("symlink", [encodeUtf8Base64(target), encodeUtf8Base64(abs)], "symlink", abs);
      watches.deliver("rename", abs);

      return undefined;
    },
    readlink: async ({ path }) => {
      const abs = norm(path);
      const b64 = await callOp("readlink", [encodeUtf8Base64(abs)], "readlink", abs);

      return decodeUtf8Base64(b64);
    },
    realpath: async ({ path }) => {
      const abs = norm(path);
      const b64 = await callOp("realpath", [encodeUtf8Base64(abs)], "realpath", abs);

      return decodeUtf8Base64(b64);
    },
    chmod: async ({ path, mode }) => {
      const abs = norm(path);
      const modeOctal = (mode & PERM_MASK).toString(OCTAL_RADIX).padStart(MODE_OCTAL_DIGITS, "0");
      await callOp("chmod", [encodeUtf8Base64(abs), modeOctal], "chmod", abs);
      watches.deliver("change", abs);

      return undefined;
    },
    utimes: async ({ path, atimeMs, mtimeMs }) => {
      const abs = norm(path);
      await callOp(
        "utimes",
        [
          encodeUtf8Base64(abs),
          String(Math.floor(atimeMs / MS_PER_SECOND)),
          String(Math.floor(mtimeMs / MS_PER_SECOND)),
        ],
        "utimes",
        abs,
      );
      watches.deliver("change", abs);

      return undefined;
    },
    lutimes: async ({ path, atimeMs, mtimeMs }) => {
      const abs = norm(path);
      await callOp(
        "lutimes",
        [
          encodeUtf8Base64(abs),
          String(Math.floor(atimeMs / MS_PER_SECOND)),
          String(Math.floor(mtimeMs / MS_PER_SECOND)),
        ],
        "lutimes",
        abs,
      );
      watches.deliver("change", abs);

      return undefined;
    },
    link: async ({ existing, path }) => {
      const absExisting = norm(existing);
      const absNew = norm(path);
      await callOp(
        "link",
        [encodeUtf8Base64(absExisting), encodeUtf8Base64(absNew)],
        "link",
        absNew,
      );
      watches.deliver("rename", absNew);

      return undefined;
    },
    statfs: async ({ path }) => {
      const abs = norm(path);
      const b64 = await callOp("statfs", [encodeUtf8Base64(abs)], "statfs", abs);

      return parseStatfsOutput(decodeUtf8Base64(b64));
    },
    truncate: async ({ path, length }) => {
      const abs = norm(path);
      await callOp("truncate", [encodeUtf8Base64(abs), String(length)], "truncate", abs);
      watches.deliver("change", abs);

      return undefined;
    },
    mkdtemp: async ({ prefix }) => {
      const absPrefix = norm(prefix);
      const b64 = await callOp("mkdtemp", [encodeUtf8Base64(absPrefix)], "mkdtemp", absPrefix);
      const created = decodeUtf8Base64(b64);
      watches.deliver("rename", created);

      return created;
    },
    watch: async ({ path, recursive }) => {
      const abs = norm(path);
      await statImpl(abs, true);

      return { id: watches.start(abs, recursive) };
    },
    changes: async ({ id, cursor }) => {
      await Promise.resolve();

      return watches.read(id, cursor);
    },
    unwatch: async ({ id }) => {
      await Promise.resolve();
      watches.end(id);

      return undefined;
    },
    open: async ({ path, flags, mode }) => {
      const abs = norm(path);
      const canRead = flags === "r" || flags.includes("+");
      const canWrite = flags !== "r";
      const isCreate = !flags.startsWith("r");
      const isExclusive = flags.includes("x");
      const isTruncate = flags.startsWith("w");
      const isAppend = flags.startsWith("a");
      let buffer: Uint8Array<ArrayBuffer>;
      if (isCreate) {
        if (isExclusive) {
          await writeFileImpl(abs, new Uint8Array(0), "wx", mode ?? DEFAULT_FILE_MODE);
          buffer = new Uint8Array(0);
        } else if (isTruncate) {
          await writeFileImpl(abs, new Uint8Array(0), "w", mode ?? DEFAULT_FILE_MODE);
          buffer = new Uint8Array(0);
        } else {
          try {
            buffer = await readFileImpl(abs);
          } catch (error) {
            if (!isProviderError(error) || error.data.code !== "ENOENT") throw error;
            await writeFileImpl(abs, new Uint8Array(0), "w", mode ?? DEFAULT_FILE_MODE);
            buffer = new Uint8Array(0);
          }
        }
      } else {
        buffer = await readFileImpl(abs);
      }
      const st = await statImpl(abs, true);
      const id = nextFd++;
      fds.set(String(id), {
        path: abs,
        read: canRead,
        write: canWrite,
        append: isAppend,
        position: 0,
        buffer,
        stat: st,
        unlinked: false,
      });

      return id;
    },
    close: async ({ fd }) => {
      await Promise.resolve();
      if (!fds.delete(String(fd))) throw providerError("EBADF", "close");

      return undefined;
    },
    read: async ({ fd, length, position }) => {
      const entry = fdEntryOf(fd, "read");
      if (!entry.read) throw providerError("EBADF", "read");
      if (!entry.unlinked) {
        entry.buffer = await readFileImpl(entry.path);
      }
      const pos = position ?? entry.position;
      if (pos >= entry.buffer.byteLength) return new Uint8Array(0);
      const slice = entry.buffer.slice(pos, Math.min(entry.buffer.byteLength, pos + length));
      if (position === null) entry.position = pos + slice.byteLength;

      return slice;
    },
    write: async ({ fd, data, position }) => {
      const entry = fdEntryOf(fd, "write");
      if (!entry.write) throw providerError("EBADF", "write");
      if (!entry.unlinked) {
        entry.buffer = await readFileImpl(entry.path);
      }
      const pos = entry.append ? entry.buffer.byteLength : (position ?? entry.position);
      const needed = pos + data.byteLength;
      if (needed > entry.buffer.byteLength) {
        const grown = new Uint8Array(needed);
        grown.set(entry.buffer);
        entry.buffer = grown;
      }
      entry.buffer.set(data, pos);
      if (position === null && !entry.append) entry.position = pos + data.byteLength;
      if (!entry.unlinked) {
        await writeFileImpl(entry.path, entry.buffer, "w");
        entry.stat = await statImpl(entry.path, true);
      } else {
        entry.stat = { ...entry.stat, size: entry.buffer.byteLength };
      }

      return Number.parseInt(String(data.byteLength), DECIMAL_RADIX);
    },
    fstat: async ({ fd }) => {
      const entry = fdEntryOf(fd, "fstat");
      if (entry.unlinked) return entry.stat;

      return statImpl(entry.path, true);
    },
    ftruncate: async ({ fd, length }) => {
      const entry = fdEntryOf(fd, "ftruncate");
      if (!entry.write) throw providerError("EBADF", "ftruncate");
      if (!entry.unlinked) {
        await callOp(
          "truncate",
          [encodeUtf8Base64(entry.path), String(length)],
          "ftruncate",
          entry.path,
        );
        entry.buffer = await readFileImpl(entry.path);
        entry.stat = await statImpl(entry.path, true);
        watches.deliver("change", entry.path);
      } else {
        const resized = new Uint8Array(length);
        resized.set(entry.buffer.subarray(0, Math.min(entry.buffer.byteLength, length)));
        entry.buffer = resized;
        entry.stat = { ...entry.stat, size: length };
      }

      return undefined;
    },
  };

  return {
    fs,
    dispose: async () => {
      disposed = true;
      await reader.cancel().catch(() => undefined);
      await writer.close().catch(() => undefined);
      await proc.close().catch(() => undefined);
    },
  };
}
