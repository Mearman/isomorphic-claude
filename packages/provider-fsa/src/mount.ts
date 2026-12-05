/**
 * Subtree mount composition helper allowing a session's working tree (e.g. `/work`) to be backed by a local `provider-fsa` directory while keeping Claude state, credentials, `/tmp` and page transcripts in browser storage.
 */
import { providerError } from "providers-contract/errors.ts";
import { segmentsOf } from "providers-contract/paths.ts";
import type { AsyncCapability } from "providers-contract/provider.ts";
import { Watches } from "providers-contract/watches.ts";

/** Change-notifying contract `fs` interface accepted by {@link createMountedFileSystem}. */
export interface WatchableFileSystem extends AsyncCapability<"fs"> {
  readonly onChange?: (
    listener: (event: Readonly<{ paths: readonly string[] }>) => void,
  ) => () => void;
}

/** Mounted file system closing any change subscriptions on teardown. */
export interface MountedFileSystem extends AsyncCapability<"fs"> {
  readonly onChange: (
    listener: (event: Readonly<{ paths: readonly string[] }>) => void,
  ) => () => void;
  readonly unmount: () => void;
}

function normalize(path: string): string {
  const parts = segmentsOf(path);

  return parts.length === 0 ? "/" : `/${parts.join("/")}`;
}

function splitMount(
  mountRoot: string,
  rawPath: string,
): Readonly<{ mounted: true; inner: string }> | Readonly<{ mounted: false }> {
  const norm = normalize(rawPath);
  if (norm === mountRoot) return { mounted: true, inner: "/" };
  if (norm.startsWith(`${mountRoot}/`)) {
    return { mounted: true, inner: norm.slice(mountRoot.length) };
  }

  return { mounted: false };
}

function externalPath(mountRoot: string, innerPath: string): string {
  const norm = normalize(innerPath);

  return norm === "/" ? mountRoot : `${mountRoot}${norm}`;
}

/**
 * Mounts `mounted` at `mountPath` (for example `"/work"`) inside `base`, translating paths, descriptors, `realpath`, and change notifications transparently.
 */
export function createMountedFileSystem(
  options: Readonly<{
    base: WatchableFileSystem;
    mountPath: string;
    mounted: WatchableFileSystem;
  }>,
): MountedFileSystem {
  const mountRoot = normalize(options.mountPath);
  if (mountRoot === "/") {
    throw providerError("EINVAL", "mount", { path: options.mountPath });
  }
  const { base, mounted } = options;
  const openTarget = new Map<number, "base" | "mounted">();
  const watchTarget = new Map<string, "base" | "mounted">();
  const localWatches = new Watches();
  const changeListeners = new Set<(event: Readonly<{ paths: readonly string[] }>) => void>();

  const forwardChange = (paths: readonly string[]): void => {
    for (const path of paths) {
      localWatches.deliver("change", path);
    }
    for (const listener of changeListeners) {
      listener({ paths });
    }
  };

  const unsubBase = base.onChange?.((event) => {
    const visible = event.paths.filter((p) => !splitMount(mountRoot, p).mounted);
    if (visible.length > 0) forwardChange(visible);
  });

  const unsubMounted = mounted.onChange?.((event) => {
    forwardChange(event.paths.map((p) => externalPath(mountRoot, p)));
  });

  const targetOf = (path: string) => {
    const split = splitMount(mountRoot, path);

    return split.mounted
      ? { which: "mounted" as const, fs: mounted, path: split.inner }
      : { which: "base" as const, fs: base, path };
  };

  const requireFdTarget = (fd: number): WatchableFileSystem =>
    openTarget.get(fd) === "mounted" ? mounted : base;

  return {
    onChange: (listener) => {
      changeListeners.add(listener);

      return () => {
        changeListeners.delete(listener);
      };
    },

    unmount: () => {
      unsubBase?.();
      unsubMounted?.();
    },

    stat: async ({ path, follow }) => {
      const target = targetOf(path);

      return target.fs.stat({ path: target.path, follow });
    },

    readFile: async ({ path }) => {
      const target = targetOf(path);

      return target.fs.readFile({ path: target.path });
    },

    writeFile: async ({ path, data, flag, mode }) => {
      const target = targetOf(path);

      return target.fs.writeFile({
        path: target.path,
        data,
        flag,
        ...(mode === undefined ? {} : { mode }),
      });
    },

    readdir: async ({ path }) => {
      const norm = normalize(path);
      const target = targetOf(norm);
      const entries = await target.fs.readdir({ path: target.path });
      const { parent, name } = (() => {
        const idx = mountRoot.lastIndexOf("/");

        return { parent: idx <= 0 ? "/" : mountRoot.slice(0, idx), name: mountRoot.slice(idx + 1) };
      })();
      if (norm === parent && !entries.some((entry) => entry.name === name)) {
        return [...entries, { name, type: "directory" as const }].sort((a, b) =>
          a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
        );
      }

      return entries;
    },

    mkdir: async ({ path, recursive, mode }) => {
      const target = targetOf(path);
      if (target.which === "mounted" && target.path === "/") {
        if (!recursive) throw providerError("EEXIST", "mkdir", { path });

        return undefined;
      }
      const created = await target.fs.mkdir({
        path: target.path,
        recursive,
        ...(mode === undefined ? {} : { mode }),
      });

      return created === undefined
        ? undefined
        : target.which === "mounted"
          ? externalPath(mountRoot, created)
          : created;
    },

    rmdir: async ({ path }) => {
      const target = targetOf(path);
      if (target.which === "mounted" && target.path === "/") {
        throw providerError("EBUSY", "rmdir", { path });
      }

      return target.fs.rmdir({ path: target.path });
    },

    unlink: async ({ path }) => {
      const target = targetOf(path);

      return target.fs.unlink({ path: target.path });
    },

    rm: async ({ path, recursive, force }) => {
      const target = targetOf(path);
      if (target.which === "mounted" && target.path === "/") {
        throw providerError("EBUSY", "rm", { path });
      }

      return target.fs.rm({ path: target.path, recursive, force });
    },

    rename: async ({ from, to }) => {
      const src = targetOf(from);
      const dst = targetOf(to);
      if (src.which !== dst.which) {
        throw providerError("EXDEV", "rename", { path: from, dest: to });
      }

      return src.fs.rename({ from: src.path, to: dst.path });
    },

    copyFile: async ({ from, to }) => {
      const src = targetOf(from);
      const dst = targetOf(to);
      if (src.which === dst.which) {
        return src.fs.copyFile({ from: src.path, to: dst.path });
      }
      const bytes = await src.fs.readFile({ path: src.path });

      return dst.fs.writeFile({ path: dst.path, data: bytes, flag: "w" });
    },

    symlink: async ({ target, path }) => {
      const dst = targetOf(path);

      return dst.fs.symlink({ target, path: dst.path });
    },

    readlink: async ({ path }) => {
      const target = targetOf(path);

      return target.fs.readlink({ path: target.path });
    },

    realpath: async ({ path }) => {
      const target = targetOf(path);
      const real = await target.fs.realpath({ path: target.path });

      return target.which === "mounted" ? externalPath(mountRoot, real) : real;
    },

    chmod: async ({ path, mode }) => {
      const target = targetOf(path);

      return target.fs.chmod({ path: target.path, mode });
    },

    utimes: async ({ path, atimeMs, mtimeMs }) => {
      const target = targetOf(path);

      return target.fs.utimes({ path: target.path, atimeMs, mtimeMs });
    },

    link: async ({ existing, path }) => {
      const src = targetOf(existing);
      const dst = targetOf(path);
      if (src.which !== dst.which) {
        throw providerError("EXDEV", "link", { path: existing, dest: path });
      }

      return src.fs.link({ existing: src.path, path: dst.path });
    },

    lutimes: async ({ path, atimeMs, mtimeMs }) => {
      const target = targetOf(path);

      return target.fs.lutimes({ path: target.path, atimeMs, mtimeMs });
    },

    statfs: async ({ path }) => {
      const target = targetOf(path);

      return target.fs.statfs({ path: target.path });
    },

    truncate: async ({ path, length }) => {
      const target = targetOf(path);

      return target.fs.truncate({ path: target.path, length });
    },

    mkdtemp: async ({ prefix }) => {
      const target = targetOf(prefix);
      const created = await target.fs.mkdtemp({ prefix: target.path });

      return target.which === "mounted" ? externalPath(mountRoot, created) : created;
    },

    open: async ({ path, flags, mode }) => {
      const target = targetOf(path);
      const fd = await target.fs.open({
        path: target.path,
        flags,
        ...(mode === undefined ? {} : { mode }),
      });
      openTarget.set(fd, target.which);

      return fd;
    },

    close: async ({ fd }) => {
      const fs = requireFdTarget(fd);
      openTarget.delete(fd);

      return fs.close({ fd });
    },

    read: async ({ fd, length, position }) => requireFdTarget(fd).read({ fd, length, position }),

    write: async ({ fd, data, position }) => requireFdTarget(fd).write({ fd, data, position }),

    fstat: async ({ fd }) => requireFdTarget(fd).fstat({ fd }),

    ftruncate: async ({ fd, length }) => requireFdTarget(fd).ftruncate({ fd, length }),

    watch: async ({ path, recursive }) => {
      const target = targetOf(path);
      const result = await target.fs.watch({ path: target.path, recursive });
      const key = `${target.which}:${result.id}`;
      watchTarget.set(key, target.which);

      return { id: key };
    },

    changes: async ({ id, cursor }) => {
      const sep = id.indexOf(":");
      const which = sep === -1 ? "base" : id.slice(0, sep);
      const rawId = sep === -1 ? id : id.slice(sep + 1);
      const fs = which === "mounted" ? mounted : base;
      const read = await fs.changes({ id: rawId, cursor });

      return which === "mounted"
        ? {
            ...read,
            changes: read.changes.map((c) => ({ ...c, path: externalPath(mountRoot, c.path) })),
          }
        : read;
    },

    unwatch: async ({ id }) => {
      const sep = id.indexOf(":");
      const which = sep === -1 ? "base" : id.slice(0, sep);
      const rawId = sep === -1 ? id : id.slice(sep + 1);
      watchTarget.delete(id);

      return (which === "mounted" ? mounted : base).unwatch({ id: rawId });
    },
  };
}
