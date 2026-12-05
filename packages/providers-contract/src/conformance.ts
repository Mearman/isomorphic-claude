/**
 * The conformance suite: the behaviour every provider must show, written once against the async interface. A provider's own test file calls `runConformance` with a factory for a fresh provider; the in-memory provider, the remote provider and the sandbox agent all run it, so they cannot drift apart.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isProviderError } from "./errors.ts";
import type { ErrorCode } from "./errors.ts";
import { RETAINED_OUTPUT_BYTES } from "./process-constants.ts";
import type { CapabilityName, ReadResult } from "./operations.ts";
import { pause, pollUntil, pollWith } from "./polling.ts";
import type { AsyncProvider } from "./provider.ts";

/** A provider under test and the empty directory the suite may use freely. */
export interface ConformanceTarget {
  readonly provider: AsyncProvider;
  /** An absolute path to an existing, empty directory. */
  readonly root: string;
  /** Called after each test, to stop servers and remove what the provider created outside its own file system. */
  readonly close?: () => Promise<void> | void;
}

/** A position in the two output channels of a process. */
type Cursor = ReadResult["cursor"];

const PROBE_INTERVAL_TICKS = 20;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** The code a promise rejects with, or a failure when it resolves or rejects with something else. */
async function codeOf(promise: Readonly<Promise<unknown>>): Promise<ErrorCode> {
  try {
    await promise;
  } catch (error) {
    if (isProviderError(error)) return error.data.code;
    throw error;
  }
  throw new Error("expected the call to fail");
}

/**
 * Registers the suite under `describe(name)`. `create` is called before each test and must return a fresh, isolated target. `options.capabilities` limits the run to the capabilities a provider offers; without it every capability is checked.
 */
export function runConformance(
  name: string,
  create: () => Promise<ConformanceTarget> | ConformanceTarget,
  options: Readonly<{ capabilities?: readonly CapabilityName[] }> = {},
): void {
  const enabled = (capability: CapabilityName): boolean =>
    options.capabilities === undefined || options.capabilities.includes(capability);
  describe(`${name} conforms to the provider contract`, () => {
    let target: ConformanceTarget;
    const at = (...parts: readonly string[]): string => `${target.root}/${parts.join("/")}`;

    beforeEach(async () => {
      target = await create();
    });
    afterEach(async () => {
      await target.close?.();
    });

    const fs = (): AsyncProvider["fs"] => target.provider.fs;
    const write = async (file: string, text: string): Promise<void> => {
      await fs().writeFile({ path: file, data: encoder.encode(text), flag: "w" });
    };
    /** Waits until a watch is live by writing a probe path until `changes` delivers it, returning the cursor after the probe. */
    const armWatch = async (id: string, probePath: string): Promise<number> => {
      let tick = 0;
      const armed = await pollUntil(
        async () => {
          if (tick % PROBE_INTERVAL_TICKS === 0) {
            await write(probePath, `probe-${String(tick)}`);
          }
          tick += 1;

          return fs().changes({ id, cursor: 0 });
        },
        (result) => result.changes.some((entry) => entry.path === probePath),
      );

      return armed.cursor;
    };
    const read = async (file: string): Promise<string> =>
      decoder.decode(await fs().readFile({ path: file }));

    describe.runIf(enabled("fs"))("files", () => {
      it("reads back what it wrote, as bytes", async () => {
        await fs().writeFile({ path: at("a.bin"), data: Uint8Array.of(0, 1, 254, 255), flag: "w" });

        expect([...(await fs().readFile({ path: at("a.bin") }))]).toEqual([0, 1, 254, 255]);
      });

      it("truncates on w, appends on a and refuses to overwrite on wx", async () => {
        await write(at("f"), "one");
        await write(at("f"), "two");
        await fs().writeFile({ path: at("f"), data: encoder.encode("+3"), flag: "a" });

        expect(await read(at("f"))).toBe("two+3");
        expect(
          await codeOf(fs().writeFile({ path: at("f"), data: Uint8Array.of(), flag: "wx" })),
        ).toBe("EEXIST");
      });

      it("reports a missing file as ENOENT naming the call and the path", async () => {
        const error = await fs()
          .readFile({ path: at("missing") })
          .then(
            () => undefined,
            (caught: unknown) => caught,
          );

        expect(isProviderError(error) && error.data).toMatchObject({
          code: "ENOENT",
          path: at("missing"),
        });
      });

      it("reads a directory as EISDIR and writes under a file as ENOTDIR", async () => {
        await fs().mkdir({ path: at("d"), recursive: false });
        await write(at("f"), "x");

        expect(await codeOf(fs().readFile({ path: at("d") }))).toBe("EISDIR");
        expect(
          await codeOf(fs().writeFile({ path: at("f", "g"), data: Uint8Array.of(), flag: "w" })),
        ).toBe("ENOTDIR");
      });

      it("sets the size and times, and the permission bits it was given", async () => {
        await fs().writeFile({
          path: at("f"),
          data: encoder.encode("hello"),
          flag: "w",
          mode: 0o640,
        });
        const before = await fs().stat({ path: at("f"), follow: true });
        await fs().chmod({ path: at("f"), mode: 0o600 });
        await fs().utimes({ path: at("f"), atimeMs: 1_000_000, mtimeMs: 2_000_000 });
        const after = await fs().stat({ path: at("f"), follow: true });

        expect(before).toMatchObject({ type: "file", size: 5 });
        expect(after.mode & 0o777).toBe(0o600);
        expect(after.mtimeMs).toBe(2_000_000);
      });

      it("truncates and extends with zero bytes", async () => {
        await write(at("f"), "abcdef");
        await fs().truncate({ path: at("f"), length: 3 });
        expect(await read(at("f"))).toBe("abc");
        await fs().truncate({ path: at("f"), length: 5 });

        expect([...(await fs().readFile({ path: at("f") }))]).toEqual([97, 98, 99, 0, 0]);
      });
    });

    describe.runIf(enabled("fs"))("directories", () => {
      it("creates a directory, lists it with types and removes it", async () => {
        await fs().mkdir({ path: at("d"), recursive: false });
        await write(at("d", "f"), "x");
        await fs().mkdir({ path: at("d", "sub"), recursive: false });
        const entries = await fs().readdir({ path: at("d") });

        expect([...entries].sort((a, b) => a.name.localeCompare(b.name))).toEqual([
          { name: "f", type: "file" },
          { name: "sub", type: "directory" },
        ]);
        expect(await codeOf(fs().rmdir({ path: at("d") }))).toBe("ENOTEMPTY");
      });

      it("makes missing parents with recursive and returns the first it created", async () => {
        await fs().mkdir({ path: at("a"), recursive: false });
        const first = await fs().mkdir({ path: at("a", "b", "c"), recursive: true });

        expect(first).toBe(at("a", "b"));
        expect(await fs().mkdir({ path: at("a", "b", "c"), recursive: true })).toBeUndefined();
        expect(await codeOf(fs().mkdir({ path: at("a", "b"), recursive: false }))).toBe("EEXIST");
        expect(await codeOf(fs().mkdir({ path: at("x", "y"), recursive: false }))).toBe("ENOENT");
      });

      it("removes a tree with rm recursive, tolerates a missing path with force and refuses a directory without recursive", async () => {
        await fs().mkdir({ path: at("t", "u"), recursive: true });
        await write(at("t", "u", "f"), "x");

        expect(await codeOf(fs().rm({ path: at("t"), recursive: false, force: false }))).toBe(
          "EISDIR",
        );
        await fs().rm({ path: at("t"), recursive: true, force: false });
        await fs().rm({ path: at("t"), recursive: true, force: true });

        expect(await codeOf(fs().stat({ path: at("t"), follow: true }))).toBe("ENOENT");
        expect(await codeOf(fs().rm({ path: at("t"), recursive: true, force: false }))).toBe(
          "ENOENT",
        );
      });

      it("makes a unique directory from a prefix", async () => {
        const one = await fs().mkdtemp({ prefix: at("tmp-") });
        const two = await fs().mkdtemp({ prefix: at("tmp-") });

        expect(one).not.toBe(two);
        expect(one.startsWith(at("tmp-"))).toBe(true);
        expect((await fs().stat({ path: one, follow: true })).type).toBe("directory");
      });
    });

    describe.runIf(enabled("fs"))("moving and linking", () => {
      it("renames a file and a directory, and copies a file", async () => {
        await write(at("a"), "x");
        await fs().rename({ from: at("a"), to: at("b") });
        await fs().copyFile({ from: at("b"), to: at("c") });
        await fs().mkdir({ path: at("d"), recursive: false });
        await write(at("d", "f"), "y");
        await fs().rename({ from: at("d"), to: at("e") });

        expect(await codeOf(fs().readFile({ path: at("a") }))).toBe("ENOENT");
        expect([await read(at("b")), await read(at("c")), await read(at("e", "f"))]).toEqual([
          "x",
          "x",
          "y",
        ]);
      });

      it("unlinks a file and refuses to unlink a directory", async () => {
        await write(at("f"), "x");
        await fs().mkdir({ path: at("d"), recursive: false });
        await fs().unlink({ path: at("f") });

        expect(await codeOf(fs().stat({ path: at("f"), follow: true }))).toBe("ENOENT");
        expect(["EISDIR", "EPERM"]).toContain(await codeOf(fs().unlink({ path: at("d") })));
      });

      it("makes a symlink that stat follows and lstat does not, and resolves it with realpath", async () => {
        await write(at("real"), "content");
        await fs().symlink({ target: at("real"), path: at("link") });

        expect((await fs().stat({ path: at("link"), follow: true })).type).toBe("file");
        expect((await fs().stat({ path: at("link"), follow: false })).type).toBe("symlink");
        expect(await fs().readlink({ path: at("link") })).toBe(at("real"));
        expect(await read(at("link"))).toBe("content");
        expect(await fs().realpath({ path: at("link") })).toBe(
          await fs().realpath({ path: at("real") }),
        );
      });

      it("link creates a second name for a file", async () => {
        await write(at("one"), "shared");
        await fs().link({ existing: at("one"), path: at("two") });

        expect((await fs().stat({ path: at("one"), follow: true })).nlink).toBe(2);
        expect((await fs().stat({ path: at("two"), follow: true })).ino).toBe(
          (await fs().stat({ path: at("one"), follow: true })).ino,
        );
        await write(at("two"), "changed through two");
        expect(await read(at("one"))).toBe("changed through two");
        await fs().unlink({ path: at("one") });
        expect(await read(at("two"))).toBe("changed through two");
        expect((await fs().stat({ path: at("two"), follow: true })).nlink).toBe(1);
        expect(await codeOf(fs().link({ existing: at("two"), path: at("two") }))).toBe("EEXIST");
        expect(await codeOf(fs().link({ existing: at("missing"), path: at("three") }))).toBe(
          "ENOENT",
        );
        await fs().mkdir({ path: at("d"), recursive: false });
        expect(["EPERM", "EISDIR"]).toContain(
          await codeOf(fs().link({ existing: at("d"), path: at("d2") })),
        );
      });

      it("lutimes changes the times of a symlink itself", async () => {
        await write(at("target"), "x");
        await fs().symlink({ target: at("target"), path: at("link") });
        const before = await fs().stat({ path: at("target"), follow: true });
        await fs().lutimes({ path: at("link"), atimeMs: 3_000_000, mtimeMs: 4_000_000 });

        expect((await fs().stat({ path: at("link"), follow: false })).mtimeMs).toBe(4_000_000);
        expect((await fs().stat({ path: at("target"), follow: true })).mtimeMs).toBe(
          before.mtimeMs,
        );
        expect(await codeOf(fs().lutimes({ path: at("missing"), atimeMs: 1, mtimeMs: 1 }))).toBe(
          "ENOENT",
        );
      });

      it("statfs reports the size of the file system", async () => {
        const stats = await fs().statfs({ path: target.root });

        expect(stats.blockSize).toBeGreaterThan(0);
        expect(stats.blocks).toBeGreaterThan(0);
        expect(stats.blocksFree).toBeLessThanOrEqual(stats.blocks);
        expect(stats.blocksAvailable).toBeLessThanOrEqual(stats.blocksFree);
        expect(stats.filesFree).toBeLessThanOrEqual(stats.files);
        expect(await codeOf(fs().statfs({ path: at("missing") }))).toBe("ENOENT");
      });

      it("watch reports a change", async () => {
        await fs().mkdir({ path: at("w"), recursive: false });
        await write(at("w", "seen.txt"), "one");
        const { id } = await fs().watch({ path: at("w"), recursive: true });
        const readyCursor = await armWatch(id, at("w", ".probe"));
        await write(at("w", "seen.txt"), "two");
        await fs().mkdir({ path: at("w", "inner"), recursive: false });
        await write(at("elsewhere"), "not watched");
        const seen = await pollUntil(
          async () => fs().changes({ id, cursor: readyCursor }),
          (result) =>
            result.changes.some((entry) => entry.path === at("w", "seen.txt")) &&
            result.changes.some((entry) => entry.path === at("w", "inner")),
        );

        expect(seen.changes.every((entry) => entry.path.startsWith(at("w")))).toBe(true);
        expect(seen.changes.some((entry) => entry.path === at("elsewhere"))).toBe(false);
        expect(await codeOf(fs().watch({ path: at("absent"), recursive: false }))).toBe("ENOENT");
        await fs().unwatch({ id });
      });

      it("changes are not repeated after the cursor moves", async () => {
        await write(at("f"), "x");
        const { id } = await fs().watch({ path: at("f"), recursive: false });
        const readyCursor = await armWatch(id, at("f"));
        await write(at("f"), "y");
        const first = await pollUntil(
          async () => fs().changes({ id, cursor: readyCursor }),
          (result) => result.changes.length > 0,
        );
        const again = await fs().changes({ id, cursor: first.cursor });

        expect(again.changes).toEqual([]);
        expect(again.cursor).toBe(first.cursor);
        await write(at("f"), "z");
        const next = await pollUntil(
          async () => fs().changes({ id, cursor: first.cursor }),
          (result) => result.changes.length > 0,
        );

        expect(next.cursor).toBeGreaterThan(first.cursor);
        expect(next.changes.every((entry) => entry.path === at("f"))).toBe(true);
        await fs().unwatch({ id });
      });

      it("unwatch ends a watch", async () => {
        await write(at("f"), "x");
        const { id } = await fs().watch({ path: at("f"), recursive: false });
        await fs().unwatch({ id });

        expect(await codeOf(fs().changes({ id, cursor: 0 }))).toBe("ESRCH");
        expect(await codeOf(fs().unwatch({ id }))).toBe("ESRCH");
      });

      it("reports a symlink loop as ELOOP", async () => {
        await fs().symlink({ target: at("two"), path: at("one") });
        await fs().symlink({ target: at("one"), path: at("two") });

        expect(await codeOf(fs().stat({ path: at("one"), follow: true }))).toBe("ELOOP");
      });
    });

    describe.runIf(enabled("fs"))("descriptors", () => {
      it("reads and writes at positions and at the current offset", async () => {
        await write(at("f"), "0123456789");
        const fd = await fs().open({ path: at("f"), flags: "r+" });
        const first = await fs().read({ fd, length: 4, position: null });
        const second = await fs().read({ fd, length: 3, position: null });
        const fixed = await fs().read({ fd, length: 2, position: 8 });
        await fs().write({ fd, data: encoder.encode("AB"), position: 0 });
        await fs().close({ fd });

        expect([decoder.decode(first), decoder.decode(second), decoder.decode(fixed)]).toEqual([
          "0123",
          "456",
          "89",
        ]);
        expect(await read(at("f"))).toBe("AB23456789");
      });

      it("creates with w, appends with a and reports the size through fstat", async () => {
        const fd = await fs().open({ path: at("n"), flags: "w+" });
        expect(await fs().write({ fd, data: encoder.encode("abc"), position: null })).toBe(3);
        expect((await fs().fstat({ fd })).size).toBe(3);
        await fs().ftruncate({ fd, length: 1 });
        await fs().close({ fd });
        const appender = await fs().open({ path: at("n"), flags: "a" });
        await fs().write({ fd: appender, data: encoder.encode("Z"), position: null });
        await fs().close({ fd: appender });

        expect(await read(at("n"))).toBe("aZ");
      });

      it("refuses a closed or unknown descriptor with EBADF and a missing file with ENOENT", async () => {
        const fd = await fs().open({ path: at("g"), flags: "w" });
        await fs().close({ fd });

        expect(await codeOf(fs().read({ fd, length: 1, position: null }))).toBe("EBADF");
        expect(await codeOf(fs().close({ fd }))).toBe("EBADF");
        expect(await codeOf(fs().open({ path: at("missing"), flags: "r" }))).toBe("ENOENT");
      });
    });

    describe.runIf(enabled("exec"))("programs", () => {
      const env = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/tmp", LC_ALL: "C" };
      const shell = async (
        line: string,
        extra: { stdin?: Uint8Array<ArrayBuffer>; env?: Record<string, string> } = {},
      ) =>
        target.provider.exec.run({
          command: { kind: "shell", line },
          cwd: target.root,
          env: { ...env, ...extra.env },
          ...(extra.stdin === undefined ? {} : { stdin: extra.stdin }),
          stdout: { kind: "capture" },
          stderr: { kind: "capture" },
        });

      it("captures standard output and the exit status of a shell command line", async () => {
        const result = await shell("echo hello; echo oops >&2; exit 3");

        expect(decoder.decode(result.stdout)).toBe("hello\n");
        expect(decoder.decode(result.stderr)).toBe("oops\n");
        expect(result).toMatchObject({ status: 3, signal: null });
      });

      it("passes the environment and the working directory", async () => {
        const result = await shell('echo "$GREETING"; pwd', { env: { GREETING: "hi there" } });
        const [greeting, directory] = decoder.decode(result.stdout).split("\n");

        expect(greeting).toBe("hi there");
        expect(await fs().realpath({ path: directory ?? "" })).toBe(
          await fs().realpath({ path: target.root }),
        );
      });

      it("feeds standard input", async () => {
        const result = await shell("cat", { stdin: encoder.encode("from stdin\n") });

        expect(decoder.decode(result.stdout)).toBe("from stdin\n");
      });

      it("runs a program with its arguments and no shell", async () => {
        const result = await target.provider.exec.run({
          command: { kind: "program", file: "echo", args: ["a b", "$HOME"] },
          cwd: target.root,
          env,
          stdout: { kind: "capture" },
          stderr: { kind: "capture" },
        });

        expect(decoder.decode(result.stdout)).toBe("a b $HOME\n");
      });

      it("writes an output channel to a file of its own file system, and drops one it discards", async () => {
        const result = await target.provider.exec.run({
          command: { kind: "shell", line: "echo to-file; echo dropped >&2" },
          cwd: target.root,
          env,
          stdout: { kind: "file", path: at("out.txt"), append: false },
          stderr: { kind: "discard" },
        });

        expect(result).toMatchObject({ status: 0 });
        expect(result.stdout.length).toBe(0);
        expect(await read(at("out.txt"))).toBe("to-file\n");
      });

      it("sees the files of the provider's file system", async () => {
        await write(at("data.txt"), "line one\nline two\n");
        const result = await shell("wc -l < data.txt; cat data.txt | head -n 1");

        expect(decoder.decode(result.stdout).replaceAll(/\s+/g, " ").trim()).toBe("2 line one");
      });

      it("reports an unknown program as status 127", async () => {
        const result = await shell("no-such-program-anywhere");

        expect(result.status).toBe(127);
      });
    });

    describe.runIf(enabled("exec"))("background programs", () => {
      const env = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/tmp", LC_ALL: "C" };
      /** The most reads of a process a test makes before it decides the process will not change. */
      const MAX_POLLS = 3000;
      const FLOOD_READ_BYTES = 8_000_000;
      /** The six-digit numbers one per line, which is more than the retention limit: `seq` prints a seven-digit number in exponent form on some systems, so the run stays below it. */
      const FLOOD_COMMAND = "seq 100000 999999";
      const FLOOD_BYTES = 900_000 * 7;
      const exec = (): AsyncProvider["exec"] => target.provider.exec;
      const begin = async (line: string, endStdin = true): Promise<string> =>
        (
          await exec().start({
            command: { kind: "shell", line },
            cwd: target.root,
            env,
            endStdin,
          })
        ).id;
      const background = async (): Promise<boolean> =>
        (await target.provider.process.info({})).background;

      /** What a reader of a process has seen so far. */
      interface Seen {
        readonly stdout: string;
        readonly stderr: string;
        readonly exited: boolean;
        readonly end: boolean;
        readonly last: ReadResult;
      }

      /** Reads a process from the start, following the cursor, until `done` holds of everything seen. */
      const follow = async (id: string, done: (seen: Readonly<Seen>) => boolean): Promise<Seen> => {
        const next = async (
          from: Readonly<{ cursor: Cursor; stdout: string; stderr: string }>,
          attempts: number,
        ): Promise<Seen> => {
          const result = await exec().read({ id, cursor: from.cursor });
          const seen: Seen = {
            stdout: from.stdout + decoder.decode(result.stdout),
            stderr: from.stderr + decoder.decode(result.stderr),
            exited: result.exit !== null,
            end: result.end,
            last: result,
          };
          if (done(seen) || attempts <= 1) return seen;
          await pause();

          return next(
            { cursor: result.cursor, stdout: seen.stdout, stderr: seen.stderr },
            attempts - 1,
          );
        };

        return next({ cursor: { stdout: 0, stderr: 0 }, stdout: "", stderr: "" }, MAX_POLLS);
      };
      const over = (seen: Readonly<{ exited: boolean; end: boolean }>): boolean =>
        seen.exited && seen.end;

      it("start returns before the program ends", async () => {
        if (await background()) {
          const id = await begin("sleep 30");

          expect((await exec().read({ id, cursor: { stdout: 0, stderr: 0 } })).exit).toBeNull();
          await exec().signal({ id, signal: "SIGKILL" });
          await follow(id, over);
        } else {
          const id = await begin("echo finished");
          const result = await exec().read({ id, cursor: { stdout: 0, stderr: 0 } });

          expect(result.exit).toMatchObject({ status: 0 });
          expect(decoder.decode(result.stdout)).toBe("finished\n");
        }
      });

      it("read returns output as it is produced", async () => {
        if (await background()) {
          const id = await begin("echo first; sleep 30");
          const seen = await follow(id, (so) => so.stdout.includes("first"));

          expect(seen.exited).toBe(false);
          const again = await exec().read({ id, cursor: seen.last.cursor });

          expect(again.stdout.length).toBe(0);
          expect(again.dropped).toEqual({ stdout: 0, stderr: 0 });
          await exec().signal({ id, signal: "SIGKILL" });
          await follow(id, over);
        } else {
          const id = await begin("echo one; echo two >&2");
          const seen = await follow(id, over);

          expect(seen.stdout).toBe("one\n");
          expect(seen.stderr).toBe("two\n");
          const repeat = await exec().read({ id, cursor: { stdout: 0, stderr: 0 } });

          expect(decoder.decode(repeat.stdout)).toBe("one\n");
        }
      });

      it("write reaches a running program", async () => {
        if (await background()) {
          const id = await begin("cat", false);
          await exec().write({ id, data: encoder.encode("hello\n"), end: false });
          await follow(id, (seen) => seen.stdout === "hello\n");
          await exec().write({ id, data: encoder.encode("bye\n"), end: true });
          const seen = await follow(id, over);

          expect(seen.stdout).toBe("hello\nbye\n");
          expect(seen.last.exit).toMatchObject({ status: 0, signal: null });
        } else {
          const id = await begin("cat");
          await follow(id, over);

          expect(await codeOf(exec().write({ id, data: encoder.encode("late"), end: false }))).toBe(
            "EPIPE",
          );
        }
      });

      it("signal ends a running program", async () => {
        if (await background()) {
          const id = await begin("sleep 30");
          await exec().signal({ id, signal: "SIGTERM" });
          const seen = await follow(id, over);

          expect(seen.last.exit).toEqual({ status: null, signal: "SIGTERM" });
        } else {
          const id = await begin("exit 4");
          await exec().signal({ id, signal: "SIGKILL" });
          const seen = await follow(id, over);

          expect(seen.last.exit).toEqual({ status: 4, signal: null });
        }
      });

      it("output past the limit is bounded without failing the process", async () => {
        const id = await begin(FLOOD_COMMAND);
        const start: Cursor = { stdout: 0, stderr: 0 };
        // Reading from the start without moving on keeps everything the process wrote that the limit allows.
        const finished = await pollUntil(
          async () => exec().read({ id, cursor: start, maxBytes: 1 }),
          (result) => result.exit !== null,
        );

        expect(finished.exit).toMatchObject({ status: 0 });
        let kept = 0;
        let dropped = 0;
        const drain = async (cursor: Readonly<Cursor>): Promise<void> => {
          const result = await exec().read({ id, cursor, maxBytes: FLOOD_READ_BYTES });
          kept += result.stdout.length;
          dropped += result.dropped.stdout;
          if (!result.end) await drain(result.cursor);
        };
        await drain(start);

        expect(kept).toBeLessThanOrEqual(RETAINED_OUTPUT_BYTES);
        expect(kept + dropped).toBe(FLOOD_BYTES);
        expect(dropped).toBeGreaterThan(0);
      });

      it("release frees a finished process", async () => {
        const id = await begin("true");
        await follow(id, over);
        await exec().release({ id });

        expect(await codeOf(exec().read({ id, cursor: { stdout: 0, stderr: 0 } }))).toBe("ESRCH");
        expect(await codeOf(exec().release({ id }))).toBe("ESRCH");
        expect(await codeOf(exec().signal({ id, signal: "SIGTERM" }))).toBe("ESRCH");
      });

      it("release refuses a program that still runs", async () => {
        if (await background()) {
          const id = await begin("sleep 30");

          expect(await codeOf(exec().release({ id }))).toBe("EBUSY");
          await exec().signal({ id, signal: "SIGKILL" });
          await follow(id, over);
          await exec().release({ id });
        } else {
          const id = await begin("echo done");

          await exec().release({ id });
          expect(await codeOf(exec().release({ id }))).toBe("ESRCH");
        }
      });

      it("start reports an unknown program as ENOENT and an unknown id as ESRCH", async () => {
        expect(
          await codeOf(
            exec().start({
              command: { kind: "program", file: "no-such-program-anywhere", args: [] },
              cwd: target.root,
              env,
              endStdin: true,
            }),
          ),
        ).toBe("ENOENT");
        expect(await codeOf(exec().read({ id: "none", cursor: { stdout: 0, stderr: 0 } }))).toBe(
          "ESRCH",
        );
      });
    });

    describe.runIf(enabled("process"))("the host", () => {
      it("describes itself with absolute directories and a positive core count", async () => {
        const info = await target.provider.process.info({});

        expect(info.homedir.startsWith("/")).toBe(true);
        expect(info.tmpdir.startsWith("/")).toBe(true);
        expect(info.cwd.startsWith("/")).toBe(true);
        expect(info.cpuCount).toBeGreaterThan(0);
        expect(info.username).not.toBe("");
      });
    });

    describe.runIf(enabled("net"))("connections", () => {
      const net = (): AsyncProvider["net"] => target.provider.net;
      /** Whether the provider says it makes connections; one that does not must refuse every `net` operation. */
      const networked = async (): Promise<boolean> =>
        (await target.provider.process.info({})).network;
      const servers: { close: (done?: () => void) => unknown }[] = [];
      afterEach(() => {
        for (const server of servers.splice(0)) server.close();
      });
      /** Starts a loopback server of this process for one test, closed after it. */
      const listening = async (
        server: Readonly<{
          listen: (port: number, host: string, done: () => void) => unknown;
          address: () => unknown;
          close: (done?: () => void) => unknown;
        }>,
      ): Promise<number> => {
        await new Promise<void>((resolve) => {
          server.listen(0, "127.0.0.1", resolve);
        });
        servers.push(server);
        const address = server.address();
        const port: unknown =
          typeof address === "object" && address !== null
            ? Reflect.get(address, "port")
            : undefined;
        if (typeof port !== "number") throw new Error("the server has no port");

        return port;
      };
      /** Reads a connection until `done` holds for what it received in all, or it is over. */
      const receive = async (
        id: string,
        done: (text: string) => boolean,
      ): Promise<{ text: string; last: Awaited<ReturnType<AsyncProvider["net"]["read"]>> }> => {
        const { value, state } = await pollWith(
          async ({ text, cursor }: Readonly<{ text: string; cursor: number }>) => {
            const chunk = await net().read({ id, cursor });

            return {
              value: chunk,
              state: { text: text + decoder.decode(chunk.data), cursor: chunk.cursor },
            };
          },
          (chunk, { text }) => done(text) || chunk.state === "closed",
          { text: "", cursor: 0 },
        );

        return { text: state.text, last: value };
      };
      /** Reads an exchange until its body has ended or it failed. */
      const exchanged = async (
        id: string,
      ): Promise<{
        status: number;
        headers: readonly (readonly [string, string])[];
        body: Uint8Array;
        error: string | null;
      }> => {
        const { value: last, state } = await pollWith(
          async ({ parts, cursor }: Readonly<{ parts: readonly Uint8Array[]; cursor: number }>) => {
            const chunk = await net().response({ id, cursor });

            return { value: chunk, state: { parts: [...parts, chunk.body], cursor: chunk.cursor } };
          },
          (chunk) => chunk.end || chunk.error !== null,
          { parts: [], cursor: 0 },
        );
        const { parts } = state;
        const body = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
        let offset = 0;
        for (const part of parts) {
          body.set(part, offset);
          offset += part.length;
        }

        return {
          status: last.head?.status ?? 0,
          headers: last.head?.headers ?? [],
          body,
          error: last.error?.code ?? null,
        };
      };

      it("refuses every operation with EACCES when the host says it has no network", async () => {
        if (await networked()) return;
        const target_ = { kind: "tcp", host: "127.0.0.1", port: 9 } as const;

        expect([
          await codeOf(net().connect({ target: target_ })),
          await codeOf(net().read({ id: "n1", cursor: 0 })),
          await codeOf(net().write({ id: "n1", data: encoder.encode("x"), end: true })),
          await codeOf(net().close({ id: "n1" })),
          await codeOf(
            net().fetch({
              url: "http://127.0.0.1:9/",
              method: "GET",
              headers: [],
              decompress: true,
            }),
          ),
          await codeOf(net().response({ id: "n1", cursor: 0 })),
          await codeOf(net().certificates({ store: "bundled" })),
        ]).toEqual(["EACCES", "EACCES", "EACCES", "EACCES", "EACCES", "EACCES", "EACCES"]);
      });

      it("carries bytes both ways over a TCP connection and sees the peer end it", async () => {
        if (!(await networked())) return;
        const { createServer } = await import("node:net");
        const port = await listening(
          createServer((socket) => {
            socket.on("data", (chunk) => {
              socket.end(`echo:${chunk.toString()}`);
            });
          }),
        );
        const { id } = await net().connect({ target: { kind: "tcp", host: "127.0.0.1", port } });
        await net().write({ id, data: encoder.encode("ping"), end: false });
        const { text, last } = await receive(id, (received) => received === "echo:ping");
        const ended = await pollUntil(
          async () => net().read({ id, cursor: last.cursor }),
          (chunk) => chunk.end,
        );
        await net().close({ id });

        expect(text).toBe("echo:ping");
        expect(ended.end).toBe(true);
        expect(await codeOf(net().read({ id, cursor: 0 }))).toBe("ESRCH");
      });

      it("reports a refused connection as closed with ECONNREFUSED", async () => {
        if (!(await networked())) return;
        const { createServer } = await import("node:net");
        const port = await listening(createServer());
        const free = servers.pop();
        await new Promise<void>((resolve) => {
          free?.close(resolve);
        });
        const { id } = await net().connect({ target: { kind: "tcp", host: "127.0.0.1", port } });
        const { last } = await receive(id, () => false);

        expect([last.state, last.error?.code]).toEqual(["closed", "ECONNREFUSED"]);
      });

      it("makes an HTTP exchange as asked, adding no header and decoding gzip only with decompress", async () => {
        if (!(await networked())) return;
        const { createServer } = await import("node:http");
        const { gzipSync } = await import("node:zlib");
        const seen: string[] = [];
        const port = await listening(
          createServer((request, response) => {
            seen.push(
              `${request.method ?? ""} ${request.url ?? ""} ${String(request.headers["x-probe"] ?? "")} ${request.headers["accept-encoding"] ?? "none"}`,
            );
            response.writeHead(201, { "content-encoding": "gzip", "x-reply": "yes" });
            response.end(gzipSync("hello"));
          }),
        );
        const ask = async (decompress: boolean): ReturnType<typeof exchanged> => {
          const { id } = await net().fetch({
            url: `http://127.0.0.1:${String(port)}/path?q=1`,
            method: "POST",
            headers: [["x-probe", "on"]],
            body: encoder.encode("body"),
            decompress,
          });

          return exchanged(id);
        };
        const plain = await ask(true);
        const encoded = await ask(false);

        expect(seen).toEqual(["POST /path?q=1 on none", "POST /path?q=1 on none"]);
        expect([
          plain.status,
          decoder.decode(plain.body),
          plain.headers.some(
            ([header, value]) => header.toLowerCase() === "x-reply" && value === "yes",
          ),
        ]).toEqual([201, "hello", true]);
        expect(decoder.decode(encoded.body)).not.toBe("hello");
      });

      it("sends a plain request through the named proxy with the whole address as its target", async () => {
        if (!(await networked())) return;
        const { createServer } = await import("node:http");
        const targets: string[] = [];
        const port = await listening(
          createServer((request, response) => {
            targets.push(request.url ?? "");
            response.end("from the proxy");
          }),
        );
        const { id } = await net().fetch({
          url: "http://origin.invalid/through",
          method: "GET",
          headers: [],
          proxy: `http://127.0.0.1:${String(port)}`,
          decompress: true,
        });
        const answer = await exchanged(id);

        expect([targets, decoder.decode(answer.body)]).toEqual([
          ["http://origin.invalid/through"],
          "from the proxy",
        ]);
      });

      it("reports an exchange with nothing listening as failed, and lists the bundled authorities", async () => {
        if (!(await networked())) return;
        const { createServer } = await import("node:net");
        const port = await listening(createServer());
        const free = servers.pop();
        await new Promise<void>((resolve) => {
          free?.close(resolve);
        });
        const { id } = await net().fetch({
          url: `http://127.0.0.1:${String(port)}/`,
          method: "GET",
          headers: [],
          decompress: true,
        });
        const failed = await exchanged(id);
        const bundled = await net().certificates({ store: "bundled" });

        expect(failed.error).toBe("ECONNREFUSED");
        expect(bundled.length).toBeGreaterThan(0);
        expect(bundled.every((pem) => pem.includes("BEGIN CERTIFICATE"))).toBe(true);
      });
    });
  });
}
