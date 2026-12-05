import nodeFs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import fs, { Dirent, fdatasync, fdatasyncSync, futimes, futimesSync } from "./fs.ts";
import fsPromises from "./fs-promises.ts";

/** What both file systems are driven through: only the calls the scenarios make, loosely typed so that Node's and the shim's overloads both satisfy it. */
interface Api {
  readFileSync: (target: string, options?: "utf8") => unknown;
  writeFileSync: (target: string, data: string) => void;
  appendFileSync: (target: string, data: string) => void;
  mkdirSync: (target: string, options?: { recursive: boolean }) => unknown;
  readdirSync: (target: string, options?: { withFileTypes: true }) => unknown[];
  statSync: (target: string) => {
    isFile: () => boolean;
    isDirectory: () => boolean;
    isSymbolicLink: () => boolean;
    size: number;
    mode: number;
    mtimeMs: number;
  };
  lstatSync: (target: string) => { isSymbolicLink: () => boolean; isFile: () => boolean };
  existsSync: (target: string) => boolean;
  unlinkSync: (target: string) => void;
  rmdirSync: (target: string) => void;
  rmSync: (target: string, options?: { recursive?: boolean; force?: boolean }) => void;
  renameSync: (from: string, to: string) => void;
  copyFileSync: (from: string, to: string) => void;
  utimesSync: (target: string, atime: number, mtime: number) => void;
  symlinkSync: (target: string, link: string) => void;
  readlinkSync: (target: string) => string;
  realpathSync: (target: string) => string;
  mkdtempSync: (prefix: string) => string;
  openSync: (target: string, flags: string) => number;
  closeSync: (fd: number) => void;
  writeSync: (fd: number, data: string) => number;
  readSync: (
    fd: number,
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
  ) => number;
  promises: {
    writeFile: (target: string, data: string) => Promise<void>;
    readFile: (target: string, options?: "utf8") => Promise<unknown>;
    stat: (target: string) => Promise<{ size: number }>;
    readdir: (target: string) => Promise<unknown>;
  };
  writeFile: (target: string, data: string, done: (error: Error | null) => void) => void;
  readFile: (
    target: string,
    options: "utf8",
    done: (error: Error | null, data?: unknown) => void,
  ) => void;
  stat: (target: string, done: (error: Error | null, stats?: { size: number }) => void) => void;
  createWriteStream: (target: string) => {
    write: (data: string) => unknown;
    end: (data?: string) => unknown;
    on: (event: string, listener: () => void) => unknown;
  };
  createReadStream: (target: string) => {
    on: (event: string, listener: (chunk?: unknown) => void) => unknown;
  };
}

interface Case {
  name: string;
  run: (api: Api, base: string, join: (...parts: readonly string[]) => string) => unknown;
}

/** The outcome of a call that may throw: the code and syscall of the failure, which Node and the shim must agree on. */
function outcome(call: () => unknown): unknown {
  try {
    call();

    return "no error";
  } catch (error) {
    if (error instanceof Error && "code" in error && "syscall" in error)
      return [error.code, error.syscall];

    throw error;
  }
}

/** A directory entry as Node and the shim both return it. */
interface Entry {
  name: string;
  isDirectory: () => boolean;
  isFile: () => boolean;
}

function isEntry(value: unknown): value is Entry {
  return (
    typeof value === "object" &&
    value !== null &&
    "name" in value &&
    typeof value.name === "string" &&
    "isDirectory" in value &&
    typeof value.isDirectory === "function" &&
    "isFile" in value &&
    typeof value.isFile === "function"
  );
}

/** Node's `fs` as an `Api`: its overloaded readers are narrowed to the one form the scenarios use. */
const nodeApi: Api = {
  ...nodeFs,
  readFileSync: (target, options) =>
    options === undefined ? nodeFs.readFileSync(target) : nodeFs.readFileSync(target, options),
  readdirSync: (target, options) =>
    options === undefined ? nodeFs.readdirSync(target) : nodeFs.readdirSync(target, options),
  promises: {
    ...nodeFs.promises,
    readFile: async (target, options) =>
      options === undefined
        ? nodeFs.promises.readFile(target)
        : nodeFs.promises.readFile(target, options),
  },
};

const cases: Case[] = [
  {
    name: "write, append, read and stat",
    run: (api, base, join) => {
      const file = join(base, "a.txt");
      api.writeFileSync(file, "hello\n");
      api.appendFileSync(file, "world");
      const stats = api.statSync(file);
      const link = api.lstatSync(file);

      return [
        api.readFileSync(file, "utf8"),
        Buffer.from(String(api.readFileSync(file, "utf8"))).length,
        stats.isFile(),
        stats.isDirectory(),
        stats.size,
        stats.mode & 0o700,
        link.isSymbolicLink(),
        api.existsSync(file),
        api.existsSync(`${file}x`),
      ];
    },
  },
  {
    name: "mkdir recursive, readdir with types, rmdir, unlink and rm",
    run: (api, base, join) => {
      const dir = join(base, "d");
      const first = api.mkdirSync(join(dir, "x", "y"), { recursive: true });
      api.writeFileSync(join(dir, "f"), "1");
      const names = api.readdirSync(dir);
      const typed = api
        .readdirSync(dir, { withFileTypes: true })
        .map((entry) =>
          isEntry(entry) ? [entry.name, entry.isDirectory(), entry.isFile()] : "not an entry",
        );
      api.unlinkSync(join(dir, "f"));
      api.rmdirSync(join(dir, "x", "y"));
      api.rmSync(dir, { recursive: true });

      return [typeof first, names, typed, api.existsSync(dir)];
    },
  },
  {
    name: "error codes and syscalls",
    run: (api, base, join) => {
      const missing = join(base, "nope");
      const results: Record<string, unknown> = {};
      results["read missing"] = outcome(() => api.readFileSync(missing));
      results["stat missing"] = outcome(() => api.statSync(missing));
      api.mkdirSync(join(base, "e"));
      api.writeFileSync(join(base, "e", "f"), "x");
      results["mkdir exists"] = outcome(() => api.mkdirSync(join(base, "e")));
      results["rmdir non-empty"] = outcome(() => {
        api.rmdirSync(join(base, "e"));
      });
      results["read dir"] = outcome(() => api.readFileSync(join(base, "e")));
      results["readdir file"] = outcome(() => api.readdirSync(join(base, "e", "f")));
      results["mkdir under file"] = outcome(() => api.mkdirSync(join(base, "e", "f", "g")));
      results["rename missing"] = outcome(() => {
        api.renameSync(missing, join(base, "other"));
      });

      return results;
    },
  },
  {
    name: "open, write, read at a position and close",
    run: (api, base, join) => {
      const file = join(base, "fd.bin");
      const writer = api.openSync(file, "w");
      api.writeSync(writer, "abcdef");
      api.closeSync(writer);
      const reader = api.openSync(file, "r");
      const buffer = Buffer.alloc(4);
      const count = api.readSync(reader, buffer, 0, 4, 1);
      api.closeSync(reader);

      return [count, buffer.toString()];
    },
  },
  {
    name: "utimes, rename, copy, mkdtemp and realpath",
    run: (api, base, join) => {
      const file = join(base, "t.txt");
      api.writeFileSync(file, "x");
      api.utimesSync(file, 1000, 2000);
      const modified = api.statSync(file).mtimeMs;
      api.renameSync(file, join(base, "u.txt"));
      api.copyFileSync(join(base, "u.txt"), join(base, "v.txt"));
      const temporary = api.mkdtempSync(join(base, "p-"));

      return [
        modified,
        api.existsSync(file),
        api.existsSync(join(base, "u.txt")),
        api.readFileSync(join(base, "v.txt"), "utf8"),
        nodePath.basename(temporary).startsWith("p-"),
        nodePath.relative(api.realpathSync(base), api.realpathSync(join(base, "u.txt"))),
      ];
    },
  },
  {
    name: "symlinks are followed by stat and not by lstat",
    run: (api, base, join) => {
      api.writeFileSync(join(base, "target.txt"), "linked");
      api.symlinkSync("target.txt", join(base, "link.txt"));

      return [
        api.readFileSync(join(base, "link.txt"), "utf8"),
        api.lstatSync(join(base, "link.txt")).isSymbolicLink(),
        api.statSync(join(base, "link.txt")).isFile(),
        api.readlinkSync(join(base, "link.txt")),
        nodePath.relative(api.realpathSync(base), api.realpathSync(join(base, "link.txt"))),
        outcome(() => {
          api.symlinkSync("x", join(base, "link.txt"));
        }),
      ];
    },
  },
];

/** Runs `run` against the shim in a fresh directory of its tree. */
let counter = 0;
function shimBase(): string {
  counter += 1;
  const base = `/vfs-case-${String(counter)}`;
  fs.mkdirSync(base, { recursive: true });

  return base;
}

const realBases: string[] = [];
function realBase(): string {
  const base = mkdtempSync(nodePath.join(tmpdir(), "fs-shim-"));
  realBases.push(base);

  return base;
}

afterAll(() => {
  for (const base of realBases) rmSync(base, { recursive: true, force: true });
});

describe("fs against node:fs", () => {
  for (const { name, run } of cases) {
    it(`gives the same result for: ${name}`, () => {
      expect(run(fs, shimBase(), nodePath.join)).toEqual(run(nodeApi, realBase(), nodePath.join));
    });
  }

  it("gives the same result through the promise forms", async () => {
    const scenario = async (api: Api, base: string): Promise<unknown> => {
      const file = nodePath.join(base, "p.txt");
      await api.promises.writeFile(file, "pp");
      const text = await api.promises.readFile(file, "utf8");
      const stats = await api.promises.stat(file);
      let code: unknown;
      try {
        await api.promises.readFile(nodePath.join(base, "none"));
      } catch (error) {
        code = error instanceof Error && "code" in error ? error.code : undefined;
      }

      return [text, stats.size, code, String(await api.promises.readdir(base))];
    };
    expect(await scenario(fs, shimBase())).toEqual(await scenario(nodeApi, realBase()));
  });

  it("gives the same result through the callback forms", async () => {
    const scenario = async (api: Api, base: string): Promise<unknown> =>
      new Promise((resolve) => {
        const file = nodePath.join(base, "cb.txt");
        api.writeFile(file, "cb", (first) => {
          api.readFile(file, "utf8", (second, text) => {
            api.stat(file, (third, stats) => {
              resolve([first, second, text, third, stats?.size]);
            });
          });
        });
      });
    expect(await scenario(fs, shimBase())).toEqual(await scenario(nodeApi, realBase()));
  });

  it("writes through createWriteStream and reads back through createReadStream", async () => {
    const scenario = async (api: Api, base: string): Promise<string> => {
      const file = nodePath.join(base, "s.txt");
      const writer = api.createWriteStream(file);
      writer.write("one ");
      await new Promise<void>((resolve) => {
        writer.on("close", resolve);
        writer.end("two");
      });

      return new Promise((resolve) => {
        let text = "";
        const reader = api.createReadStream(file);
        reader.on("data", (chunk) => {
          text += String(chunk);
        });
        reader.on("close", () => {
          resolve(text);
        });
      });
    };
    expect(await scenario(fs, shimBase())).toBe(await scenario(nodeApi, realBase()));
  });
});

describe("fs behaviour of the shim", () => {
  it("returns undefined for a missing path with throwIfNoEntry false", () => {
    const base = shimBase();
    expect(fs.statSync(`${base}/none`, { throwIfNoEntry: false })).toBeUndefined();
    expect(fs.lstatSync(`${base}/none`, { throwIfNoEntry: false })).toBeUndefined();
    expect(() => fs.statSync(`${base}/none`)).toThrow(/ENOENT/);
  });

  it("makes a Dirent of each directory entry, with its name, parent and kind", () => {
    const base = shimBase();
    fs.writeFileSync(`${base}/f`, "x");
    fs.mkdirSync(`${base}/d`);
    const entries = fs.readdirSync(base, { withFileTypes: true });
    const [entry] = entries.filter((candidate) => candidate.name === "f");
    expect(entry).toBeInstanceOf(Dirent);
    expect(entries.find((candidate) => candidate.name === "d")?.isDirectory()).toBe(true);
    expect(entry?.isFile()).toBe(true);
    expect(entry?.name).toBe("f");
    expect(entry?.parentPath).toBe(base);
  });

  it("reports open as the failing syscall of a missing file", () => {
    const base = shimBase();
    try {
      fs.readFileSync(`${base}/none`);
      expect.unreachable();
    } catch (error) {
      expect(error).toMatchObject({
        code: "ENOENT",
        syscall: "open",
        path: `${base}/none`,
        errno: -2,
      });
      expect(String(error)).toContain(", open '");
    }
  });

  it("fails to unlink a directory with EISDIR", () => {
    const base = shimBase();
    fs.mkdirSync(`${base}/dir`);
    expect(() => {
      fs.unlinkSync(`${base}/dir`);
    }).toThrow(/EISDIR/);
  });

  it("opens a directory for reading but fails to read it", () => {
    const base = shimBase();
    const fd = fs.openSync(base, "r");
    expect(() => fs.readSync(fd, Buffer.alloc(1))).toThrow(/EISDIR/);
    fs.closeSync(fd);
    expect(() => {
      fs.closeSync(fd);
    }).not.toThrow();
    expect(() => fs.fstatSync(fd)).toThrow(/EBADF/);
  });

  it("appends through an append descriptor and truncates through a descriptor", () => {
    const base = shimBase();
    fs.writeFileSync(`${base}/log`, "ab");
    const fd = fs.openSync(`${base}/log`, "a");
    fs.writeSync(fd, "cd");
    fs.ftruncateSync(fd, 3);
    fs.closeSync(fd);
    expect(fs.readFileSync(`${base}/log`, "utf8")).toBe("abc");
  });

  it("dumps every file of the tree and installs the dump on globalThis", () => {
    const base = shimBase();
    fs.writeFileSync(`${base}/dumped.txt`, "d");
    const dumped = fs.dump();
    expect(new TextDecoder().decode(dumped[`${base}/dumped.txt`])).toBe("d");
    expect(globalThis.__VFS_DUMP).toBe(fs.dump);
  });

  it("seeds files and their parent directories", () => {
    const base = shimBase();
    fs.seed({ [`${base}/s/a/b.txt`]: "seeded", [`${base}/s/bytes`]: new Uint8Array([1, 2]) });
    expect(fs.readFileSync(`${base}/s/a/b.txt`, "utf8")).toBe("seeded");
    expect(fs.readFileSync(`${base}/s/bytes`)).toEqual(Buffer.from([1, 2]));
  });

  it("removes a missing path quietly only with force", () => {
    const base = shimBase();
    expect(() => {
      fs.rmSync(`${base}/none`);
    }).toThrow(/ENOENT/);
    expect(() => {
      fs.rmSync(`${base}/none`, { force: true });
    }).not.toThrow();
    fs.mkdirSync(`${base}/d`);
    expect(() => {
      fs.rmSync(`${base}/d`);
    }).toThrow(/EISDIR/);
  });

  it("keeps stat results distinct per node with stable inode numbers", () => {
    const base = shimBase();
    fs.writeFileSync(`${base}/one`, "1");
    fs.writeFileSync(`${base}/two`, "2");
    expect(fs.statSync(`${base}/one`).ino).toBe(fs.statSync(`${base}/one`).ino);
    expect(fs.statSync(`${base}/one`).ino).not.toBe(fs.statSync(`${base}/two`).ino);
  });

  it("reads and writes through a file handle", async () => {
    const base = shimBase();
    const handle = await fsPromises.open(`${base}/h.txt`, "w");
    await handle.write("handle");
    await handle.close();
    const reader = await fsPromises.open(`${base}/h.txt`, "r");
    expect(String(await reader.readFile("utf8"))).toBe("handle");
    expect(String(await fsPromises.readFile(reader, "utf8"))).toBe("handle");
    expect((await reader.stat()).size).toBe(6);
    await reader.close();
  });

  it("exposes the same promise functions as fs.promises", () => {
    expect(fs.promises.readFile).toBeTypeOf("function");
    expect(fsPromises).toBe(fs.promises);
    expect(fs.watch).toBeTypeOf("function");
    expect(fs.constants.O_APPEND).toBe(0o2000);
    expect(fs.realpathSync.native).toBe(fs.realpathSync);
  });

  it("throws a TypeError when a callback form has no callback", () => {
    expect(() => {
      Reflect.apply(fs.stat, undefined, ["/"]);
    }).toThrow(TypeError);
  });
});

describe("the directory, copy, link, time and size calls", () => {
  it("opendir lists a directory entry by entry, with types, in the three forms, and refuses a closed one", async () => {
    const base = shimBase();
    fs.mkdirSync(`${base}/dir/sub`, { recursive: true });
    fs.writeFileSync(`${base}/dir/a.txt`, "a");
    const dir = fs.opendirSync(`${base}/dir`);
    const first = dir.readSync();
    const second = dir.readSync();

    expect([first?.name, first?.isFile(), second?.name, second?.isDirectory()]).toEqual([
      "a.txt",
      true,
      "sub",
      true,
    ]);
    expect(dir.readSync()).toBeNull();
    dir.closeSync();
    expect(() => dir.readSync()).toThrow("closed");
    const names: string[] = [];
    for await (const entry of await fsPromises.opendir(`${base}/dir`)) names.push(entry.name);
    expect(names).toEqual(["a.txt", "sub"]);
    await expect(fsPromises.opendir(`${base}/absent`)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("cp copies a tree, a file and a symlink, and refuses what Node refuses", async () => {
    const base = shimBase();
    fs.mkdirSync(`${base}/src/deep`, { recursive: true });
    fs.writeFileSync(`${base}/src/one.txt`, "one");
    fs.writeFileSync(`${base}/src/deep/two.txt`, "two");
    fs.symlinkSync("one.txt", `${base}/src/link`);
    expect(() => {
      fs.cpSync(`${base}/src`, `${base}/plain`);
    }).toThrow("Recursive option is not enabled");
    expect(() => {
      fs.cpSync(`${base}/src`, `${base}/src/inside`, { recursive: true });
    }).toThrow("subdirectory of self");
    fs.cpSync(`${base}/src`, `${base}/copy`, { recursive: true });
    fs.writeFileSync(`${base}/copy/one.txt`, "kept");
    fs.cpSync(`${base}/src/one.txt`, `${base}/copy/one.txt`, { force: false });
    await fsPromises.cp(`${base}/src/deep/two.txt`, `${base}/file.txt`);

    expect(fs.readFileSync(`${base}/copy/deep/two.txt`, "utf8")).toBe("two");
    expect(fs.readlinkSync(`${base}/copy/link`)).toBe("one.txt");
    expect(fs.readFileSync(`${base}/copy/one.txt`, "utf8")).toBe("kept");
    expect(fs.readFileSync(`${base}/file.txt`, "utf8")).toBe("two");
    expect(() => {
      fs.cpSync(`${base}/src/one.txt`, `${base}/copy/one.txt`, {
        force: false,
        errorOnExist: true,
      });
    }).toThrow("already exists");
  });

  it("link makes a second name, lutimes and statfs answer, in the sync, callback and promise forms", async () => {
    const base = shimBase();
    fs.writeFileSync(`${base}/orig`, "x");
    fs.linkSync(`${base}/orig`, `${base}/other`);
    await fsPromises.link(`${base}/orig`, `${base}/third`);
    fs.symlinkSync("orig", `${base}/sym`);
    fs.lutimesSync(`${base}/sym`, 100, 200);
    await fsPromises.lutimes(`${base}/sym`, new Date(300_000), new Date(400_000));
    const size = fs.statfsSync(base);
    const big = fs.statfsSync(base, { bigint: true });
    const viaCallback = await new Promise<number>((resolve, reject) => {
      fs.statfs(base, (error, stats) => {
        if (error === null && stats !== undefined) resolve(stats.bsize);
        else reject(error ?? new Error("statfs gave no stats"));
      });
    });

    expect(fs.statSync(`${base}/orig`).nlink).toBe(3);
    expect(fs.lstatSync(`${base}/sym`).mtimeMs).toBe(400_000);
    expect(size.bsize).toBeGreaterThan(0);
    expect(size.bfree).toBeLessThanOrEqual(size.blocks);
    expect(typeof big.bsize).toBe("bigint");
    expect(viaCallback).toBe(size.bsize);
    expect(() => {
      fs.linkSync(`${base}/orig`, `${base}/other`);
    }).toThrow("EEXIST");
  });

  it("supports fdatasyncSync and fdatasync on named and default exports", async () => {
    const base = shimBase();
    const target = `${base}/flushed.txt`;
    fs.writeFileSync(target, "data");
    const fd = fs.openSync(target, "r");
    try {
      expect(() => {
        fs.fdatasyncSync();
        fdatasyncSync();
      }).not.toThrow();
      const defaultError = await new Promise<Error | null>((resolve) => {
        fs.fdatasync(fd, (error) => {
          resolve(error);
        });
      });
      const namedError = await new Promise<Error | null>((resolve) => {
        fdatasync(fd, (error) => {
          resolve(error);
        });
      });
      expect(defaultError).toBeNull();
      expect(namedError).toBeNull();
    } finally {
      fs.closeSync(fd);
    }
  });

  it("sets timestamps via futimesSync, futimes callback, and FileHandle.utimes", async () => {
    const base = shimBase();
    const target = `${base}/timed.txt`;
    fs.writeFileSync(target, "data");
    const fd = fs.openSync(target, "r+");
    try {
      fs.futimesSync(fd, 120, 240);
      expect(fs.statSync(target).mtimeMs).toBe(240_000);

      futimesSync(fd, new Date(360_000), new Date(480_000));
      expect(fs.statSync(target).mtimeMs).toBe(480_000);

      const callbackError = await new Promise<Error | null>((resolve) => {
        futimes(fd, 500, 600, (error) => {
          resolve(error);
        });
      });
      expect(callbackError).toBeNull();
      expect(fs.statSync(target).mtimeMs).toBe(600_000);
    } finally {
      fs.closeSync(fd);
    }
    expect(() => {
      fs.futimesSync(fd, 1, 2);
    }).toThrow("EBADF");

    const handle = await fsPromises.open(target, "r+");
    try {
      await handle.utimes(new Date(700_000), new Date(800_000));
      expect(fs.statSync(target).mtimeMs).toBe(800_000);
    } finally {
      await handle.close();
    }
  });

  it("reads and stats embedded /$bunfs/ text and binary assets without touching session storage", async () => {
    vi.stubGlobal("__ASSETS", { "/$bunfs/root/note.txt": "embedded hello" });
    vi.stubGlobal("__BINARY_ASSETS", {
      "/$bunfs/root/blob.zst": Buffer.from([40, 181, 47, 253, 1, 2]).toString("base64"),
    });
    try {
      expect(fs.existsSync("/$bunfs/root/note.txt")).toBe(true);
      expect(fs.existsSync("/$bunfs/root/blob.zst")).toBe(true);
      expect(fs.existsSync("/$bunfs/root")).toBe(true);
      expect(fs.existsSync("/$bunfs/root/missing.txt")).toBe(false);

      expect(fs.statSync("/$bunfs/root/note.txt").isFile()).toBe(true);
      expect(fs.statSync("/$bunfs/root/note.txt").size).toBe(14);
      expect(fs.statSync("/$bunfs/root").isDirectory()).toBe(true);
      expect(fs.lstatSync("/$bunfs/root/blob.zst").size).toBe(6);
      expect(() => {
        fs.accessSync("/$bunfs/root/note.txt");
      }).not.toThrow();
      expect(fs.realpathSync("/$bunfs/root/sub/../note.txt")).toBe("/$bunfs/root/note.txt");

      expect(fs.readFileSync("/$bunfs/root/note.txt", "utf8")).toBe("embedded hello");
      const rawNote = fs.readFileSync("/$bunfs/root/note.txt");
      expect(Buffer.isBuffer(rawNote)).toBe(true);
      expect(rawNote.toString("utf8")).toBe("embedded hello");

      const binary = await fsPromises.readFile("/$bunfs/root/blob.zst");
      expect(Buffer.isBuffer(binary)).toBe(true);
      if (typeof binary === "string") throw new TypeError("expected Buffer for binary read");
      expect(Array.from(binary)).toEqual([40, 181, 47, 253, 1, 2]);

      expect(() => fs.readFileSync("/$bunfs/root/missing.txt")).toThrow("ENOENT");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
