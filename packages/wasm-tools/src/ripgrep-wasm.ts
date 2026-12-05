/**
 * Real Rust `ripgrep` (`wasm32-wasip1` from `ripgrep@0.3.1`) decoded in pure JS with `brotli` and executed through a minimal browser-safe WASI preview1 shim over `providers-contract`.
 */
import decompress from "brotli/decompress.js";
import { isProviderError } from "providers-contract/errors.ts";
import type { StatData } from "providers-contract/operations.ts";
import { resolveFrom } from "providers-contract/paths.ts";
import type { AsyncCapability, SyncCapability } from "providers-contract/provider.ts";
import { snapshotReadVfs, syncFsToReadVfs, type SyncReadVfs } from "./vfs-adapter.ts";

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

const WASI_ERRNO = {
  SUCCESS: 0,
  ACCES: 2,
  BADF: 8,
  EXIST: 20,
  INVAL: 28,
  IO: 29,
  ISDIR: 31,
  NAMETOOLONG: 37,
  NOENT: 44,
  NOSYS: 52,
  NOTDIR: 54,
  NOTSUP: 58,
  PERM: 63,
} as const;

const WASI_FT = {
  UNKNOWN: 0,
  CHARACTER_DEVICE: 2,
  DIRECTORY: 3,
  REGULAR_FILE: 4,
  SYMBOLIC_LINK: 7,
} as const;

const ZERO_N = 0n;
const ONE_N = 1n;
const NEG_ONE_N = -1n;
const RIGHTS_FD_WRITE_BIT = 6n;
const PREOPENTYPE_DIR = 0;
const OFLAGS_DIRECTORY = 2;
const OFLAGS_CREAT = 1;
const RIGHTS_ALL = ~ZERO_N;
const SYMLINK_FOLLOW_BIT = 1;
const WHENCE_SET = 0;
const WHENCE_CUR = 1;
const WHENCE_END = 2;
const CLOCK_REALTIME = 0;
const CLOCK_MONOTONIC = 1;
const PTR_STRIDE = 4;
const IOV_STRIDE = 8;
const IOV_LEN_OFFSET = 4;
const DIRENT_HEADER_BYTES = 24;
const DIRENT_INO_OFFSET = 8;
const DIRENT_NAMLEN_OFFSET = 16;
const DIRENT_TYPE_OFFSET = 20;
const FDSTAT_FILETYPE_OFFSET = 0;
const FDSTAT_FLAGS_OFFSET = 1;
const FDSTAT_FS_FLAGS_OFFSET = 2;
const FDSTAT_PAD_OFFSET = 4;
const FDSTAT_RIGHTS_BASE_OFFSET = 8;
const FDSTAT_RIGHTS_INHERITING_OFFSET = 16;
const PRESTAT_DIR_LEN_OFFSET = 4;
const FILESTAT_INO_OFFSET = 8;
const FILESTAT_TYPE_OFFSET = 16;
const FILESTAT_NLINK_OFFSET = 24;
const FILESTAT_SIZE_OFFSET = 32;
const FILESTAT_ATIM_OFFSET = 40;
const FILESTAT_MTIM_OFFSET = 48;
const FILESTAT_CTIM_OFFSET = 56;
const NS_PER_MS = 1_000_000n;
const READONLY_RIGHTS_MASK = ONE_N << RIGHTS_FD_WRITE_BIT;
const RANDOM_CHUNK_LIMIT = 65_536;
const STDERR_FD = 2;
const STDOUT_FD = 1;
const EXIT_ERROR = 2;

/** Result returned by {@link runRipgrepWasm} and {@link runRipgrepWasmSync}. */
export interface RipgrepRunResult {
  readonly status: number;
  readonly stdout: Uint8Array<ArrayBuffer>;
  readonly stderr: Uint8Array<ArrayBuffer>;
}

interface WasiDirent {
  readonly nameBytes: Uint8Array;
  readonly ino: bigint;
  readonly type: number;
}

type FdSlot =
  | Readonly<{ kind: "stdio"; channel: 0 | 1 | 2 }>
  | Readonly<{
      kind: "dir";
      hostPath: string;
      preopenName?: string;
      dirents?: WasiDirent[];
    }>
  | {
      readonly kind: "file";
      readonly data: Uint8Array<ArrayBuffer>;
      readonly stat: StatData;
      pos: number;
    };

class WasiExit extends Error {
  readonly code: number;

  constructor(code: number) {
    super(`wasi exit: ${String(code)}`);
    this.code = code;
  }
}

let compiledRgModule: Promise<WebAssembly.Module> | undefined;
let compiledRgModuleSync: WebAssembly.Module | undefined;

/** Decompresses and compiles `rg.wasm` once per realm, caching the compiled `WebAssembly.Module`. */
export async function getRipgrepWasmModule(): Promise<WebAssembly.Module> {
  if (compiledRgModuleSync !== undefined) return compiledRgModuleSync;
  compiledRgModule ??= (async () => {
    const { getCompressedBytes } = await import("../node_modules/ripgrep/lib/_rg.wasm.mjs");
    const wasmBytes = decompress(getCompressedBytes());
    const copy = new Uint8Array(wasmBytes.byteLength);
    copy.set(wasmBytes);
    const mod = await WebAssembly.compile(copy);
    compiledRgModuleSync = mod;

    return mod;
  })();

  return compiledRgModule;
}

function mapVfsError(error: unknown): number {
  if (!isProviderError(error)) return WASI_ERRNO.IO;
  switch (error.data.code) {
    case "ENOENT":
      return WASI_ERRNO.NOENT;
    case "EBADF":
      return WASI_ERRNO.BADF;
    case "EACCES":
      return WASI_ERRNO.ACCES;
    case "EPERM":
      return WASI_ERRNO.PERM;
    case "EISDIR":
      return WASI_ERRNO.ISDIR;
    case "ENOTDIR":
      return WASI_ERRNO.NOTDIR;
    case "EEXIST":
      return WASI_ERRNO.EXIST;
    case "EINVAL":
      return WASI_ERRNO.INVAL;
    case "ENOSYS":
      return WASI_ERRNO.NOSYS;
    case "EAGAIN":
    case "EBUSY":
    case "EIO":
    case "ELOOP":
    case "EMFILE":
    case "ENOTEMPTY":
    case "EPIPE":
    case "ESRCH":
    case "EXDEV":
    default:
      return WASI_ERRNO.IO;
  }
}

function filetypeOf(type: StatData["type"]): number {
  if (type === "file") return WASI_FT.REGULAR_FILE;
  if (type === "directory") return WASI_FT.DIRECTORY;
  if (type === "symlink") return WASI_FT.SYMBOLIC_LINK;

  return WASI_FT.UNKNOWN;
}

function writeFilestat(view: DataView, ptr: number, stat: Readonly<StatData>): void {
  view.setBigUint64(ptr, ONE_N, true);
  view.setBigUint64(ptr + FILESTAT_INO_OFFSET, BigInt(stat.ino), true);
  view.setUint8(ptr + FILESTAT_TYPE_OFFSET, filetypeOf(stat.type));
  view.setBigUint64(ptr + FILESTAT_NLINK_OFFSET, BigInt(stat.nlink), true);
  view.setBigUint64(ptr + FILESTAT_SIZE_OFFSET, BigInt(stat.size), true);
  view.setBigUint64(
    ptr + FILESTAT_ATIM_OFFSET,
    BigInt(Math.max(0, Math.round(stat.atimeMs))) * NS_PER_MS,
    true,
  );
  view.setBigUint64(
    ptr + FILESTAT_MTIM_OFFSET,
    BigInt(Math.max(0, Math.round(stat.mtimeMs))) * NS_PER_MS,
    true,
  );
  view.setBigUint64(
    ptr + FILESTAT_CTIM_OFFSET,
    BigInt(Math.max(0, Math.round(stat.ctimeMs))) * NS_PER_MS,
    true,
  );
}

function writeStdioStat(view: DataView, ptr: number): void {
  view.setBigUint64(ptr, ZERO_N, true);
  view.setBigUint64(ptr + FILESTAT_INO_OFFSET, ZERO_N, true);
  view.setUint8(ptr + FILESTAT_TYPE_OFFSET, WASI_FT.CHARACTER_DEVICE);
  view.setBigUint64(ptr + FILESTAT_NLINK_OFFSET, ONE_N, true);
  view.setBigUint64(ptr + FILESTAT_SIZE_OFFSET, ZERO_N, true);
  view.setBigUint64(ptr + FILESTAT_ATIM_OFFSET, ZERO_N, true);
  view.setBigUint64(ptr + FILESTAT_MTIM_OFFSET, ZERO_N, true);
  view.setBigUint64(ptr + FILESTAT_CTIM_OFFSET, ZERO_N, true);
}

function concatChunks(chunks: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = chunks.reduce((sum, item) => sum + item.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return out;
}

function executeWasiRipgrep(
  wasmModule: WebAssembly.Module,
  options: Readonly<{
    vfs: SyncReadVfs;
    args: readonly string[];
    cwd: string;
    env: Readonly<Record<string, string>>;
  }>,
): RipgrepRunResult {
  const cwd = resolveFrom("/", options.cwd);
  const normalizedArgs = ["rg", ...options.args];
  const argBytes = normalizedArgs.map((arg) => ENCODER.encode(`${arg}\0`));
  const envBytes = Object.entries(options.env).map(([k, v]) => ENCODER.encode(`${k}=${v}\0`));
  const stdoutChunks: Uint8Array[] = [];
  const stderrChunks: Uint8Array[] = [];

  const extraPreopens = new Set<string>();
  for (const arg of options.args) {
    if (arg.startsWith("-")) continue;
    if (arg.startsWith("/")) {
      const normalized = resolveFrom("/", arg);
      if (normalized !== cwd && !extraPreopens.has(normalized)) {
        extraPreopens.add(normalized);
      }
    }
  }

  const fds: (FdSlot | undefined)[] = [
    { kind: "stdio", channel: 0 },
    { kind: "stdio", channel: STDOUT_FD },
    { kind: "stdio", channel: STDERR_FD },
    { kind: "dir", hostPath: cwd, preopenName: "." },
    ...[...extraPreopens].map((abs) => ({
      kind: "dir" as const,
      hostPath: abs,
      preopenName: abs,
    })),
  ];

  const wasmState: { memory: WebAssembly.Memory | undefined } = { memory: undefined };
  const view = (): DataView => {
    if (wasmState.memory === undefined) throw new Error("WASM memory not initialised");

    return new DataView(wasmState.memory.buffer);
  };
  const bytes = (): Uint8Array => {
    if (wasmState.memory === undefined) throw new Error("WASM memory not initialised");

    return new Uint8Array(wasmState.memory.buffer);
  };

  const resolveInDir = (dirFd: number, ptr: number, len: number): string | undefined => {
    const slot = fds[dirFd];
    if (slot?.kind !== "dir") return undefined;
    const rawRel = DECODER.decode(bytes().subarray(ptr, ptr + len));

    return resolveFrom(slot.hostPath, rawRel);
  };

  const wasi: Record<string, WebAssembly.ImportValue> = {
    proc_exit: (code: number): never => {
      throw new WasiExit(code);
    },
    sched_yield: () => WASI_ERRNO.SUCCESS,
    poll_oneoff: () => WASI_ERRNO.NOTSUP,

    args_sizes_get: (argcPtr: number, bufSizePtr: number) => {
      const dv = view();
      dv.setUint32(argcPtr, argBytes.length, true);
      dv.setUint32(
        bufSizePtr,
        argBytes.reduce((sum, item) => sum + item.byteLength, 0),
        true,
      );

      return WASI_ERRNO.SUCCESS;
    },

    args_get: (argvPtr: number, argvBufPtr: number) => {
      const dv = view();
      const mem = bytes();
      let ptr = argvPtr;
      let buf = argvBufPtr;
      for (const item of argBytes) {
        dv.setUint32(ptr, buf, true);
        ptr += PTR_STRIDE;
        mem.set(item, buf);
        buf += item.byteLength;
      }

      return WASI_ERRNO.SUCCESS;
    },

    environ_sizes_get: (countPtr: number, bufSizePtr: number) => {
      const dv = view();
      dv.setUint32(countPtr, envBytes.length, true);
      dv.setUint32(
        bufSizePtr,
        envBytes.reduce((sum, item) => sum + item.byteLength, 0),
        true,
      );

      return WASI_ERRNO.SUCCESS;
    },

    environ_get: (environPtr: number, environBufPtr: number) => {
      const dv = view();
      const mem = bytes();
      let ptr = environPtr;
      let buf = environBufPtr;
      for (const item of envBytes) {
        dv.setUint32(ptr, buf, true);
        ptr += PTR_STRIDE;
        mem.set(item, buf);
        buf += item.byteLength;
      }

      return WASI_ERRNO.SUCCESS;
    },

    clock_time_get: (id: number, _precision: bigint, timePtr: number) => {
      let ns: bigint;
      if (id === CLOCK_REALTIME) {
        ns = BigInt(Date.now()) * NS_PER_MS;
      } else if (id === CLOCK_MONOTONIC) {
        const ms = typeof performance === "object" ? performance.now() : Date.now();
        ns = BigInt(Math.round(ms)) * NS_PER_MS;
      } else {
        return WASI_ERRNO.INVAL;
      }
      view().setBigUint64(timePtr, ns, true);

      return WASI_ERRNO.SUCCESS;
    },

    random_get: (bufPtr: number, bufLen: number) => {
      const mem = bytes();
      let offset = 0;
      while (offset < bufLen) {
        const chunkLen = Math.min(RANDOM_CHUNK_LIMIT, bufLen - offset);
        const chunk = new Uint8Array(chunkLen);
        globalThis.crypto.getRandomValues(chunk);
        mem.set(chunk, bufPtr + offset);
        offset += chunkLen;
      }

      return WASI_ERRNO.SUCCESS;
    },

    fd_read: (fd: number, iovsPtr: number, iovsLen: number, nreadPtr: number) => {
      const slot = fds[fd];
      if (slot === undefined) return WASI_ERRNO.BADF;
      const dv = view();
      const mem = bytes();
      let total = 0;
      for (let i = 0; i < iovsLen; i += 1) {
        const bufPtr = dv.getUint32(iovsPtr + i * IOV_STRIDE, true);
        const bufLen = dv.getUint32(iovsPtr + i * IOV_STRIDE + IOV_LEN_OFFSET, true);
        let readCount: number;
        if (slot.kind === "file") {
          const available = Math.max(0, slot.data.byteLength - slot.pos);
          readCount = Math.min(bufLen, available);
          mem.set(slot.data.subarray(slot.pos, slot.pos + readCount), bufPtr);
          slot.pos += readCount;
        } else if (slot.kind === "stdio" && slot.channel === 0) {
          readCount = 0;
        } else {
          return WASI_ERRNO.BADF;
        }
        total += readCount;
        if (readCount < bufLen) break;
      }
      dv.setUint32(nreadPtr, total, true);

      return WASI_ERRNO.SUCCESS;
    },

    fd_write: (fd: number, iovsPtr: number, iovsLen: number, nwrittenPtr: number) => {
      const slot = fds[fd];
      if (slot?.kind !== "stdio" || slot.channel === 0) {
        return slot === undefined ? WASI_ERRNO.BADF : WASI_ERRNO.ACCES;
      }
      const dv = view();
      const mem = bytes();
      let total = 0;
      for (let i = 0; i < iovsLen; i += 1) {
        const bufPtr = dv.getUint32(iovsPtr + i * IOV_STRIDE, true);
        const bufLen = dv.getUint32(iovsPtr + i * IOV_STRIDE + IOV_LEN_OFFSET, true);
        const copy = new Uint8Array(bufLen);
        copy.set(mem.subarray(bufPtr, bufPtr + bufLen));
        if (slot.channel === STDOUT_FD) stdoutChunks.push(copy);
        else stderrChunks.push(copy);
        total += bufLen;
      }
      dv.setUint32(nwrittenPtr, total, true);

      return WASI_ERRNO.SUCCESS;
    },

    fd_close: (fd: number) => {
      if (fds[fd] === undefined) return WASI_ERRNO.BADF;
      fds[fd] = undefined;

      return WASI_ERRNO.SUCCESS;
    },

    fd_tell: (fd: number, offsetPtr: number) => {
      const slot = fds[fd];
      if (slot?.kind !== "file") return WASI_ERRNO.BADF;
      view().setBigUint64(offsetPtr, BigInt(slot.pos), true);

      return WASI_ERRNO.SUCCESS;
    },

    fd_seek: (fd: number, offset: bigint, whence: number, newOffsetPtr: number) => {
      const slot = fds[fd];
      if (slot?.kind !== "file") return WASI_ERRNO.BADF;
      const base =
        whence === WHENCE_SET
          ? ZERO_N
          : whence === WHENCE_CUR
            ? BigInt(slot.pos)
            : whence === WHENCE_END
              ? BigInt(slot.data.byteLength)
              : NEG_ONE_N;
      if (base < ZERO_N) return WASI_ERRNO.INVAL;
      const next = base + offset;
      if (next < ZERO_N) return WASI_ERRNO.INVAL;
      slot.pos = Number(next);
      view().setBigUint64(newOffsetPtr, next, true);

      return WASI_ERRNO.SUCCESS;
    },

    fd_readdir: (...rawArgs: readonly (number | bigint)[]) => {
      const fd = Number(rawArgs[0] ?? 0);
      const bufPtr = Number(rawArgs[1] ?? 0);
      const bufLen = Number(rawArgs[2] ?? 0);
      const cookie = BigInt(rawArgs[3] ?? 0);
      const bufUsedPtr = Number(rawArgs[4] ?? 0);
      const slot = fds[fd];
      if (slot?.kind !== "dir") return WASI_ERRNO.BADF;
      const dv = view();
      const mem = bytes();
      try {
        let dirents = slot.dirents;
        if (dirents === undefined) {
          dirents = options.vfs.readdir(slot.hostPath).map((entry) => ({
            nameBytes: ENCODER.encode(entry.name),
            ino: ZERO_N,
            type: filetypeOf(entry.type),
          }));
          fds[fd] = { ...slot, dirents };
        }
        let used = 0;
        for (let i = Number(cookie); i < dirents.length; i += 1) {
          const entry = dirents[i];
          if (entry === undefined) continue;
          if (bufLen - used < DIRENT_HEADER_BYTES) {
            used = bufLen;
            break;
          }
          dv.setBigUint64(bufPtr + used, BigInt(i + 1), true);
          dv.setBigUint64(bufPtr + used + DIRENT_INO_OFFSET, entry.ino, true);
          dv.setUint32(bufPtr + used + DIRENT_NAMLEN_OFFSET, entry.nameBytes.byteLength, true);
          dv.setUint8(bufPtr + used + DIRENT_TYPE_OFFSET, entry.type);
          used += DIRENT_HEADER_BYTES;
          const space = Math.min(entry.nameBytes.byteLength, bufLen - used);
          mem.set(entry.nameBytes.subarray(0, space), bufPtr + used);
          used += space;
          if (space < entry.nameBytes.byteLength) {
            used = bufLen;
            break;
          }
        }
        dv.setUint32(bufUsedPtr, used, true);

        return WASI_ERRNO.SUCCESS;
      } catch (error) {
        return mapVfsError(error);
      }
    },

    fd_filestat_get: (fd: number, filestatPtr: number) => {
      const slot = fds[fd];
      if (slot === undefined) return WASI_ERRNO.BADF;
      const dv = view();
      if (slot.kind === "stdio") {
        writeStdioStat(dv, filestatPtr);

        return WASI_ERRNO.SUCCESS;
      }
      if (slot.kind === "file") {
        writeFilestat(dv, filestatPtr, slot.stat);

        return WASI_ERRNO.SUCCESS;
      }
      try {
        writeFilestat(dv, filestatPtr, options.vfs.stat(slot.hostPath, true));

        return WASI_ERRNO.SUCCESS;
      } catch (error) {
        return mapVfsError(error);
      }
    },

    fd_fdstat_set_flags: () => WASI_ERRNO.SUCCESS,

    fd_fdstat_get: (fd: number, fdstatPtr: number) => {
      const slot = fds[fd];
      if (slot === undefined) return WASI_ERRNO.BADF;
      const dv = view();
      const filetype =
        slot.kind === "stdio"
          ? WASI_FT.CHARACTER_DEVICE
          : slot.kind === "dir"
            ? WASI_FT.DIRECTORY
            : WASI_FT.REGULAR_FILE;
      dv.setUint8(fdstatPtr + FDSTAT_FILETYPE_OFFSET, filetype);
      dv.setUint8(fdstatPtr + FDSTAT_FLAGS_OFFSET, 0);
      dv.setUint16(fdstatPtr + FDSTAT_FS_FLAGS_OFFSET, 0, true);
      dv.setUint32(fdstatPtr + FDSTAT_PAD_OFFSET, 0, true);
      dv.setBigUint64(fdstatPtr + FDSTAT_RIGHTS_BASE_OFFSET, RIGHTS_ALL, true);
      dv.setBigUint64(fdstatPtr + FDSTAT_RIGHTS_INHERITING_OFFSET, RIGHTS_ALL, true);

      return WASI_ERRNO.SUCCESS;
    },

    fd_prestat_get: (fd: number, prestatPtr: number) => {
      const slot = fds[fd];
      if (slot?.kind !== "dir" || slot.preopenName === undefined) return WASI_ERRNO.BADF;
      const dv = view();
      dv.setUint8(prestatPtr, PREOPENTYPE_DIR);
      dv.setUint32(
        prestatPtr + PRESTAT_DIR_LEN_OFFSET,
        ENCODER.encode(slot.preopenName).byteLength,
        true,
      );

      return WASI_ERRNO.SUCCESS;
    },

    fd_prestat_dir_name: (fd: number, pathPtr: number, pathLen: number) => {
      const slot = fds[fd];
      if (slot?.kind !== "dir" || slot.preopenName === undefined) return WASI_ERRNO.BADF;
      const name = ENCODER.encode(slot.preopenName);
      if (name.byteLength > pathLen) return WASI_ERRNO.NAMETOOLONG;
      bytes().set(name, pathPtr);

      return WASI_ERRNO.SUCCESS;
    },

    path_open: (...rawArgs: readonly (number | bigint)[]) => {
      const dirFd = Number(rawArgs[0] ?? 0);
      const pathPtr = Number(rawArgs[2] ?? 0);
      const pathLen = Number(rawArgs[3] ?? 0);
      const oflags = Number(rawArgs[4] ?? 0);
      const fsRightsBase = BigInt(rawArgs[5] ?? 0);
      const openedFdPtr = Number(rawArgs[8] ?? 0);
      const fullPath = resolveInDir(dirFd, pathPtr, pathLen);
      if (fullPath === undefined) return WASI_ERRNO.BADF;
      if ((oflags & OFLAGS_CREAT) !== 0 || (fsRightsBase & READONLY_RIGHTS_MASK) !== ZERO_N) {
        return WASI_ERRNO.ACCES;
      }
      try {
        const stat = options.vfs.stat(fullPath, true);
        if (stat.type === "directory") {
          fds.push({ kind: "dir", hostPath: fullPath });
          view().setUint32(openedFdPtr, fds.length - 1, true);

          return WASI_ERRNO.SUCCESS;
        }
        if ((oflags & OFLAGS_DIRECTORY) !== 0) return WASI_ERRNO.NOTDIR;
        const data = options.vfs.readFile(fullPath);
        fds.push({ kind: "file", data, stat, pos: 0 });
        view().setUint32(openedFdPtr, fds.length - 1, true);

        return WASI_ERRNO.SUCCESS;
      } catch (error) {
        return mapVfsError(error);
      }
    },

    path_filestat_get: (...rawArgs: readonly number[]) => {
      const dirFd = rawArgs[0] ?? 0;
      const flags = rawArgs[1] ?? 0;
      const pathPtr = rawArgs[2] ?? 0;
      const pathLen = rawArgs[3] ?? 0;
      const filestatPtr = rawArgs[4] ?? 0;
      const fullPath = resolveInDir(dirFd, pathPtr, pathLen);
      if (fullPath === undefined) return WASI_ERRNO.BADF;
      try {
        const stat = options.vfs.stat(fullPath, (flags & SYMLINK_FOLLOW_BIT) !== 0);
        writeFilestat(view(), filestatPtr, stat);

        return WASI_ERRNO.SUCCESS;
      } catch (error) {
        return mapVfsError(error);
      }
    },

    path_readlink: (...rawArgs: readonly number[]) => {
      const dirFd = rawArgs[0] ?? 0;
      const pathPtr = rawArgs[1] ?? 0;
      const pathLen = rawArgs[2] ?? 0;
      const bufPtr = rawArgs[3] ?? 0;
      const bufLen = rawArgs[4] ?? 0;
      const bufUsedPtr = rawArgs[5] ?? 0;
      const fullPath = resolveInDir(dirFd, pathPtr, pathLen);
      if (fullPath === undefined) return WASI_ERRNO.BADF;
      try {
        const encoded = ENCODER.encode(options.vfs.readlink(fullPath));
        const len = Math.min(encoded.byteLength, bufLen);
        bytes().set(encoded.subarray(0, len), bufPtr);
        view().setUint32(bufUsedPtr, len, true);

        return WASI_ERRNO.SUCCESS;
      } catch (error) {
        return mapVfsError(error);
      }
    },
  };

  const instance = new WebAssembly.Instance(wasmModule, { wasi_snapshot_preview1: wasi });
  const exportedMemory = instance.exports["memory"];
  const start = instance.exports["_start"];
  if (!(exportedMemory instanceof WebAssembly.Memory) || typeof start !== "function") {
    throw new Error("ripgrep wasm exports are incomplete");
  }
  wasmState.memory = exportedMemory;

  let status = 0;
  try {
    Reflect.apply(start, undefined, []);
  } catch (error) {
    if (error instanceof WasiExit) {
      status = error.code;
    } else {
      stderrChunks.push(
        ENCODER.encode(`${error instanceof Error ? error.message : String(error)}\n`),
      );
      status = EXIT_ERROR;
    }
  }

  return {
    status,
    stdout: concatChunks(stdoutChunks),
    stderr: concatChunks(stderrChunks),
  };
}

function searchRootsFromArgs(args: readonly string[], cwd: string): string[] {
  const roots = new Set<string>([resolveFrom("/", cwd)]);
  let skipNext = false;
  const valueFlags = new Set([
    "-A",
    "-B",
    "-C",
    "-E",
    "-M",
    "-e",
    "-f",
    "-g",
    "-j",
    "-m",
    "-r",
    "-t",
    "-T",
    "--after-context",
    "--before-context",
    "--color",
    "--colors",
    "--context",
    "--context-separator",
    "--encoding",
    "--engine",
    "--field-context-separator",
    "--field-match-separator",
    "--file",
    "--glob",
    "--iglob",
    "--ignore-file",
    "--max-columns",
    "--max-count",
    "--max-depth",
    "--max-filesize",
    "--path-separator",
    "--pre",
    "--pre-glob",
    "--regexp",
    "--replace",
    "--sort",
    "--sortr",
    "--threads",
    "--type",
    "--type-add",
    "--type-clear",
    "--type-not",
  ]);
  let sawPattern = false;
  const filesMode = args.includes("--files");
  for (const arg of args) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (arg === "--") continue;
    if (arg.startsWith("-")) {
      if (valueFlags.has(arg)) skipNext = true;
      continue;
    }
    if (!sawPattern && !filesMode) {
      sawPattern = true;
      continue;
    }
    roots.add(resolveFrom(cwd, arg));
  }

  return [...roots];
}

/** Runs compiled `ripgrep` Wasm asynchronously against any `providers-contract` file system (`SyncCapability<"fs">` or `AsyncCapability<"fs">`). */
export async function runRipgrepWasm(
  options: Readonly<{
    fs: AsyncCapability<"fs">;
    syncFs?: SyncCapability<"fs">;
    args: readonly string[];
    cwd: string;
    env?: Readonly<Record<string, string>>;
  }>,
): Promise<RipgrepRunResult> {
  const wasmModule = await getRipgrepWasmModule();
  const vfs =
    options.syncFs !== undefined
      ? syncFsToReadVfs(options.syncFs)
      : await snapshotReadVfs(options.fs, searchRootsFromArgs(options.args, options.cwd));

  return executeWasiRipgrep(wasmModule, {
    vfs,
    args: options.args,
    cwd: options.cwd,
    env: options.env ?? {},
  });
}

/** Runs compiled `ripgrep` Wasm synchronously once {@link getRipgrepWasmModule} has preloaded. */
export function runRipgrepWasmSync(
  options: Readonly<{
    syncFs: SyncCapability<"fs">;
    args: readonly string[];
    cwd: string;
    env?: Readonly<Record<string, string>>;
  }>,
): RipgrepRunResult {
  if (compiledRgModuleSync === undefined) {
    throw new Error("call getRipgrepWasmModule() before runRipgrepWasmSync()");
  }

  return executeWasiRipgrep(compiledRgModuleSync, {
    vfs: syncFsToReadVfs(options.syncFs),
    args: options.args,
    cwd: options.cwd,
    env: options.env ?? {},
  });
}
