import { mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runConformance } from "providers-contract/conformance.ts";
import { isProviderError } from "providers-contract/errors.ts";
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

runConformance("the node provider", async () => {
  const root = temporaryDirectory();
  const provider = createNodeProvider({ root, allowExec: true });

  return Promise.resolve({ provider: provider.async, root });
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
