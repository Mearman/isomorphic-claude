import { mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runConformance } from "providers-contract/conformance.ts";
import { pollUntil } from "providers-contract/polling.ts";
import { isProviderError } from "providers-contract/errors.ts";
import { MAX_OUTPUT_BYTES } from "./node-exec.ts";
import { createNodeProvider } from "./node-provider.ts";

const directories: string[] = [];

/** A fresh real directory the test may use and that is removed afterwards. */
function temporaryDirectory(): string {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), "provider-node-")));
  directories.push(directory);

  return directory;
}

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

runConformance("the node provider", () => {
  const root = temporaryDirectory();
  const provider = createNodeProvider({ root, allowExec: true });

  return { provider: provider.async, root, close: provider.endConnection };
});

describe("the node provider's background processes", () => {
  const env = { PATH: "/usr/local/bin:/usr/bin:/bin" };
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);

      return true;
    } catch {
      return false;
    }
  };
  const settle = async (until: () => boolean): Promise<boolean> => pollUntil(until, (done) => done);
  const firstLine = async (
    provider: Readonly<ReturnType<typeof createNodeProvider>>,
    id: string,
  ): Promise<string> =>
    pollUntil(
      () =>
        new TextDecoder().decode(
          provider.sync.exec.read({ id, cursor: { stdout: 0, stderr: 0 } }).stdout,
        ),
      (text) => text.includes("\n"),
    );

  it("signal reaches what the program started", async () => {
    const root = temporaryDirectory();
    const provider = createNodeProvider({ root, allowExec: true });
    const { id } = provider.sync.exec.start({
      command: { kind: "shell", line: "sleep 30 & echo $!; wait" },
      cwd: root,
      env,
      endStdin: true,
    });
    const child = Number((await firstLine(provider, id)).trim());

    expect(alive(child)).toBe(true);
    provider.sync.exec.signal({ id, signal: "SIGKILL" });

    expect(await settle(() => !alive(child))).toBe(true);
    provider.endConnection();
  });

  it("endConnection kills what still runs and forgets every process", async () => {
    const root = temporaryDirectory();
    const provider = createNodeProvider({ root, allowExec: true });
    const { id } = provider.sync.exec.start({
      command: { kind: "shell", line: "echo $$; exec sleep 30" },
      cwd: root,
      env,
      endStdin: true,
    });
    const pid = Number((await firstLine(provider, id)).trim());
    provider.endConnection();

    expect(await settle(() => !alive(pid))).toBe(true);
    expect(() => provider.sync.exec.read({ id, cursor: { stdout: 0, stderr: 0 } })).toThrow(
      /no such process/,
    );
  });

  it("refuses a program outside the confined working directory", () => {
    const root = temporaryDirectory();
    const provider = createNodeProvider({ root, allowExec: true });

    expect(() =>
      provider.sync.exec.start({
        command: { kind: "shell", line: "true" },
        cwd: "/",
        env,
        endStdin: true,
      }),
    ).toThrow(/permission denied/);
  });
});

describe("the node provider's confinement", () => {
  const code = async (promise: Readonly<Promise<unknown>>): Promise<string> => {
    try {
      await promise;
    } catch (error) {
      return isProviderError(error) ? error.data.code : "other";
    }

    return "none";
  };

  it("refuses a path outside the root, including one that reaches out through a symlink", async () => {
    const root = temporaryDirectory();
    const outside = temporaryDirectory();
    symlinkSync(outside, path.join(root, "escape"));
    const { async: provider } = createNodeProvider({ root });

    expect(await code(provider.fs.readFile({ path: path.join(outside, "x") }))).toBe("EACCES");
    expect(
      await code(provider.fs.readFile({ path: `${root}/../${path.basename(outside)}/x` })),
    ).toBe("EACCES");
    expect(
      await code(
        provider.fs.writeFile({
          path: path.join(root, "escape", "x"),
          data: Uint8Array.of(),
          flag: "w",
        }),
      ),
    ).toBe("EACCES");
    expect(await code(provider.fs.mkdir({ path: path.join(root, "ok"), recursive: false }))).toBe(
      "none",
    );
  });

  it("lets a program ask what the root's ancestors are, and nothing more of them", async () => {
    const root = temporaryDirectory();
    const { async: provider } = createNodeProvider({ root });
    const parent = path.dirname(root);

    expect(await code(provider.fs.stat({ path: parent, follow: false }))).toBe("none");
    expect(await code(provider.fs.realpath({ path: parent }))).toBe("none");
    expect(await code(provider.fs.readdir({ path: parent }))).toBe("EACCES");
    expect(
      await code(provider.fs.stat({ path: path.join(parent, "sibling"), follow: false })),
    ).toBe("EACCES");
    expect(
      await code(provider.fs.readFile({ path: path.join(root, "..", path.basename(parent)) })),
    ).toBe("EACCES");
  });

  it("refuses to run programs unless they were allowed, and a working directory outside the root", async () => {
    const root = temporaryDirectory();
    const request = {
      command: { kind: "shell", line: "true" },
      cwd: root,
      env: {},
      stdout: { kind: "discard" },
      stderr: { kind: "discard" },
    } as const;

    expect(await code(createNodeProvider({ root }).async.exec.run(request))).toBe("other");
    expect(
      await code(
        createNodeProvider({ root, allowExec: true }).async.exec.run({ ...request, cwd: tmpdir() }),
      ),
    ).toBe("EACCES");
  });
});

describe("the node provider's one-shot output bound", () => {
  it("stops a run that writes past the memory bound and fails the call with EIO", () => {
    const root = temporaryDirectory();
    const provider = createNodeProvider({ root, allowExec: true });
    const run = (): unknown =>
      provider.sync.exec.run({
        command: { kind: "shell", line: `head -c ${String(MAX_OUTPUT_BYTES + 1)} /dev/zero` },
        cwd: root,
        env: { PATH: "/usr/bin:/bin" },
        stdout: { kind: "capture" },
        stderr: { kind: "capture" },
      });

    expect(run).toThrow(/i\/o error/);
    provider.endConnection();
  });

  it("returns the whole output of a run that stays within the bound", () => {
    const root = temporaryDirectory();
    const provider = createNodeProvider({ root, allowExec: true });
    const WRITTEN = 1024 * 1024;
    const result = provider.sync.exec.run({
      command: { kind: "shell", line: `head -c ${String(WRITTEN)} /dev/zero; echo done` },
      cwd: root,
      env: { PATH: "/usr/bin:/bin" },
      stdout: { kind: "capture" },
      stderr: { kind: "capture" },
    });

    expect(result.status).toBe(0);
    expect(result.stdout.length).toBe(WRITTEN + "done\n".length);
    provider.endConnection();
  });
});
