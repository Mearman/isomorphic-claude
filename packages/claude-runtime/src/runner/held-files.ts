/**
 * A provider whose held files (see `host/held.ts`) live in memory beside another provider's file system: every operation on a held path goes to a file system in memory, every other to the provider's own, and a directory listing of the configuration directory shows both. Nothing written to a held path reaches the other provider, so the CLI's sign-in never lands in a session's store or on a sandbox agent's disk.
 */
import { toAsync } from "providers-contract/adapt.ts";
import { isProviderError } from "providers-contract/errors.ts";
import type {
  AsyncFileSystem,
  AsyncProvider,
  SyncFileSystem,
} from "providers-contract/provider.ts";
import { createMemoryFileSystem } from "provider-memory/memory-fs.ts";
import { HELD_NAME, isHeldPath } from "../host/held.ts";

/** The first descriptor this provider hands out for a held file (2 to the 30th): far above any the other provider gives, so the two never meet. */
const HELD_FD_BASE = 1_073_741_824;

/** A held file system in memory, the descriptors it has open, and what this provider calls them. */
interface Held {
  readonly fs: AsyncFileSystem;
  readonly fds: Map<number, number>;
  next: number;
}

/** Whether `path` is the configuration directory or a directory above it, whose removal takes the held files with it. */
function contains(path: string, configDir: string): boolean {
  return path === configDir || configDir.startsWith(`${path === "/" ? "" : path}/`);
}

/**
 * `base` with the held files of `configDir` in memory, starting with `files` (by name in that directory, as text).
 * @param base - The provider every other path goes to.
 * @param configDir - The CLI's configuration directory on the machine `base` is.
 * @param files - The held files the run starts with.
 */
export async function withHeldFiles(
  base: AsyncProvider,
  configDir: string,
  files: Readonly<Record<string, string>>,
): Promise<AsyncProvider> {
  const held: Held = { fs: toAsync<"fs">(createMemoryFileSystem()), fds: new Map(), next: 0 };
  const encoder = new TextEncoder();
  const ensureDir = async (): Promise<void> => {
    await held.fs.mkdir({ path: configDir, recursive: true });
  };
  await ensureDir();
  await Promise.all(
    Object.entries(files)
      .filter(([name]) => name.startsWith(HELD_NAME) && !name.includes("/"))
      .map(async ([name, text]) =>
        held.fs.writeFile({ path: `${configDir}/${name}`, data: encoder.encode(text), flag: "w" }),
      ),
  );
  const isHeld = (path: string): boolean => isHeldPath(path, configDir);
  /** The file system a path's operation goes to. */
  const on = (path: string): AsyncFileSystem => (isHeld(path) ? held.fs : base.fs);
  /** The held file system's descriptor for one this provider handed out, or undefined for the other provider's. */
  const heldFd = (fd: number): number | undefined => held.fds.get(fd);
  /** Copies a file's bytes from one side to the other, for a move or copy between a held path and any other. */
  const transfer = async (from: string, to: string): Promise<void> => {
    const data = await on(from).readFile({ path: from });
    if (isHeld(to)) await ensureDir();
    await on(to).writeFile({ path: to, data, flag: "w" });
  };
  const fs: AsyncFileSystem = {
    ...base.fs,
    stat: async (request) => on(request.path).stat(request),
    readFile: async (request) => on(request.path).readFile(request),
    writeFile: async (request) => {
      if (isHeld(request.path)) await ensureDir();

      return on(request.path).writeFile(request);
    },
    readdir: async (request) => {
      const listed = await base.fs.readdir(request);
      if (request.path !== configDir) return listed;
      const own = await held.fs.readdir({ path: configDir });

      return [...listed.filter((entry) => !own.some(({ name }) => name === entry.name)), ...own];
    },
    mkdir: async (request) => on(request.path).mkdir(request),
    rmdir: async (request) => on(request.path).rmdir(request),
    unlink: async (request) => on(request.path).unlink(request),
    rm: async (request) => {
      if (!isHeld(request.path) && contains(request.path, configDir)) {
        await held.fs.rm({ path: configDir, recursive: true, force: true });
        await ensureDir();
      }

      return on(request.path).rm(request);
    },
    rename: async (request) => {
      if (isHeld(request.from) === isHeld(request.to)) return on(request.from).rename(request);
      await transfer(request.from, request.to);
      await on(request.from).unlink({ path: request.from });

      return undefined;
    },
    copyFile: async (request) => {
      if (isHeld(request.from) === isHeld(request.to)) return on(request.from).copyFile(request);
      await transfer(request.from, request.to);

      return undefined;
    },
    link: async (request) => {
      if (isHeld(request.existing) === isHeld(request.path)) return on(request.path).link(request);
      await transfer(request.existing, request.path);

      return undefined;
    },
    symlink: async (request) => on(request.path).symlink(request),
    readlink: async (request) => on(request.path).readlink(request),
    realpath: async (request) => on(request.path).realpath(request),
    chmod: async (request) => on(request.path).chmod(request),
    utimes: async (request) => on(request.path).utimes(request),
    lutimes: async (request) => on(request.path).lutimes(request),
    truncate: async (request) => on(request.path).truncate(request),
    open: async (request) => {
      if (!isHeld(request.path)) return base.fs.open(request);
      await ensureDir();
      const fd = await held.fs.open(request);
      const named = HELD_FD_BASE + held.next;
      held.next += 1;
      held.fds.set(named, fd);

      return named;
    },
    close: async (request) => {
      const fd = heldFd(request.fd);
      if (fd === undefined) return base.fs.close(request);
      held.fds.delete(request.fd);

      return held.fs.close({ fd });
    },
    read: async (request) => {
      const fd = heldFd(request.fd);

      return fd === undefined ? base.fs.read(request) : held.fs.read({ ...request, fd });
    },
    write: async (request) => {
      const fd = heldFd(request.fd);

      return fd === undefined ? base.fs.write(request) : held.fs.write({ ...request, fd });
    },
    fstat: async (request) => {
      const fd = heldFd(request.fd);

      return fd === undefined ? base.fs.fstat(request) : held.fs.fstat({ fd });
    },
    ftruncate: async (request) => {
      const fd = heldFd(request.fd);

      return fd === undefined ? base.fs.ftruncate(request) : held.fs.ftruncate({ ...request, fd });
    },
  };

  return { ...base, fs };
}

/** What a held file system read reports: every held file in `configDir`, by name, as text. */
export function readHeldFiles(
  fs: Readonly<Pick<SyncFileSystem, "readdir" | "readFile">>,
  configDir: string,
): Record<string, string> {
  const decoder = new TextDecoder();
  let entries: ReturnType<SyncFileSystem["readdir"]>;
  try {
    entries = fs.readdir({ path: configDir });
  } catch (error) {
    // A run that removed its configuration directory holds nothing; any other failure is the run's to see.
    if (isProviderError(error) && error.data.code === "ENOENT") return {};
    throw error;
  }

  return Object.fromEntries(
    entries
      .filter(
        (entry) => entry.type === "file" && isHeldPath(`${configDir}/${entry.name}`, configDir),
      )
      .map((entry) => [
        entry.name,
        decoder.decode(fs.readFile({ path: `${configDir}/${entry.name}` })),
      ]),
  );
}
