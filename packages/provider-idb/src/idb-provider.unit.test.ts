import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { afterEach, describe, expect, it } from "vitest";
import { runConformance } from "providers-contract/conformance.ts";
import { pollUntil } from "providers-contract/polling.ts";
import { isProviderError } from "providers-contract/errors.ts";
import { deleteSession, listSessions, openSession } from "./session.ts";
import type { IdbEnvironment, IdbProvider } from "./session.ts";

const decoder = new TextDecoder();
const encoder = new TextEncoder();
const opened: IdbProvider[] = [];

/** A fresh in-memory IndexedDB for one test, and sessions opened on it. */
function world(): { environment: IdbEnvironment; open: (id: string) => Promise<IdbProvider> } {
  const environment: IdbEnvironment = { indexedDB: new IDBFactory(), keyRange: IDBKeyRange };

  return {
    environment,
    open: async (id) => {
      const provider = await openSession(id, { environment });
      opened.push(provider);

      return provider;
    },
  };
}

afterEach(() => {
  for (const provider of opened.splice(0)) provider.disconnect();
});

runConformance(
  "the idb provider",
  async () => {
    const { open } = world();
    const provider = await open("conformance");
    await provider.fs.mkdir({ path: "/conformance", recursive: true });

    return { provider, root: "/conformance" };
  },
  { capabilities: ["fs", "process"] },
);

describe("the idb provider", () => {
  it("two connections write one session and each sees the commit of the other", async () => {
    const { open } = world();
    const first = await open("shared");
    const second = await open("shared");
    const seen: string[] = [];
    second.fs.onChange((change) => {
      seen.push(`${change.operation} ${change.paths.join(",")}`);
    });
    await first.fs.writeFile({ path: "/a.txt", data: encoder.encode("one"), flag: "w" });
    await second.fs.writeFile({ path: "/a.txt", data: encoder.encode("-two"), flag: "a" });
    await first.fs.writeFile({ path: "/b.txt", data: encoder.encode("b"), flag: "w" });

    expect(decoder.decode(await first.fs.readFile({ path: "/a.txt" }))).toBe("one-two");
    expect(decoder.decode(await second.fs.readFile({ path: "/b.txt" }))).toBe("b");
    expect((await second.fs.readdir({ path: "/" })).map((entry) => entry.name)).toEqual([
      "a.txt",
      "b.txt",
    ]);
    await expect.poll(() => seen.length).toBeGreaterThanOrEqual(2);
    expect(seen).toContain("writeFile /a.txt");
    expect(seen).toContain("writeFile /b.txt");
  });

  it("watch reports a change another connection made, and tells a created file from a written one", async () => {
    const { open } = world();
    const first = await open("kinds");
    const second = await open("kinds");
    await first.fs.mkdir({ path: "/d", recursive: false });
    const { id } = await second.fs.watch({ path: "/d", recursive: true });
    await first.fs.writeFile({ path: "/d/new.txt", data: encoder.encode("a"), flag: "w" });
    await first.fs.writeFile({ path: "/d/new.txt", data: encoder.encode("b"), flag: "w" });
    await first.fs.mkdir({ path: "/d/sub", recursive: false });
    const seen = await pollUntil(
      async () => second.fs.changes({ id, cursor: 0 }),
      (result) => result.changes.length >= 4,
    );

    expect(seen.changes).toEqual([
      { event: "rename", path: "/d/new.txt" },
      { event: "change", path: "/d/new.txt" },
      { event: "change", path: "/d/new.txt" },
      { event: "rename", path: "/d/sub" },
    ]);
  });

  it("appends from two connections at once are each kept, in some order", async () => {
    const { open } = world();
    const first = await open("race");
    const second = await open("race");
    await first.fs.writeFile({ path: "/log", data: new Uint8Array(0), flag: "w" });
    await Promise.all(
      Array.from({ length: 25 }, async (_unused, index) => {
        const side = index % 2 === 0 ? first : second;
        await side.fs.writeFile({
          path: "/log",
          data: encoder.encode(`${String(index)};`),
          flag: "a",
        });
      }),
    );
    const parts = decoder
      .decode(await first.fs.readFile({ path: "/log" }))
      .split(";")
      .filter(Boolean);

    expect(parts.map(Number).sort((a, b) => a - b)).toEqual(
      Array.from({ length: 25 }, (_u, i) => i),
    );
  });

  it("separate sessions do not interfere", async () => {
    const { open } = world();
    const one = await open("one");
    const two = await open("two");
    await one.fs.writeFile({ path: "/x", data: encoder.encode("from one"), flag: "w" });
    await two.fs.writeFile({ path: "/x", data: encoder.encode("from two"), flag: "w" });
    await two.fs.mkdir({ path: "/only-two", recursive: true });

    expect(decoder.decode(await one.fs.readFile({ path: "/x" }))).toBe("from one");
    expect(decoder.decode(await two.fs.readFile({ path: "/x" }))).toBe("from two");
    expect((await one.fs.readdir({ path: "/" })).map((entry) => entry.name)).toEqual(["x"]);
  });

  it("rename moves a tree in one transaction", async () => {
    const { open } = world();
    const provider = await open("rename");
    const { fs } = provider;
    await fs.mkdir({ path: "/a/deep/er", recursive: true });
    await fs.writeFile({ path: "/a/deep/er/file", data: encoder.encode("kept"), flag: "w" });
    await fs.mkdir({ path: "/target", recursive: true });
    await fs.writeFile({ path: "/target/blocker", data: encoder.encode("x"), flag: "w" });
    const failed = await fs.rename({ from: "/a", to: "/target" }).then(
      () => "renamed",
      (error: unknown) => (isProviderError(error) ? error.data.code : "other"),
    );

    expect(failed).toBe("ENOTEMPTY");
    expect(decoder.decode(await fs.readFile({ path: "/a/deep/er/file" }))).toBe("kept");
    await fs.rename({ from: "/a", to: "/moved" });
    expect(decoder.decode(await fs.readFile({ path: "/moved/deep/er/file" }))).toBe("kept");
    await expect(fs.stat({ path: "/a", follow: true })).rejects.toMatchObject({
      data: { code: "ENOENT" },
    });
  });

  it("a session survives closing and reopening the database", async () => {
    const { environment, open } = world();
    const before = await open("persisted");
    await before.fs.mkdir({ path: "/work/project", recursive: true });
    await before.fs.writeFile({
      path: "/work/project/notes.txt",
      data: encoder.encode("still here"),
      flag: "w",
    });
    before.disconnect();
    const after = await open("persisted");

    expect(decoder.decode(await after.fs.readFile({ path: "/work/project/notes.txt" }))).toBe(
      "still here",
    );
    expect((await listSessions(environment)).map((session) => session.id)).toEqual(["persisted"]);
  });

  it("lists sessions and deletes one with its data", async () => {
    const { environment, open } = world();
    await (await open("keep")).fs.writeFile({ path: "/k", data: encoder.encode("k"), flag: "w" });
    const gone = await open("gone");
    gone.disconnect();
    await deleteSession("gone", environment);

    expect((await listSessions(environment)).map((session) => session.id)).toEqual(["keep"]);
    const reopened = await open("gone");
    expect(await reopened.fs.readdir({ path: "/" })).toEqual([]);
  });

  it("a file unlinked while open stays readable through its descriptor until the last close", async () => {
    const { open } = world();
    const { fs } = await open("orphan");
    await fs.writeFile({ path: "/f", data: encoder.encode("data"), flag: "w" });
    const fd = await fs.open({ path: "/f", flags: "r" });
    await fs.unlink({ path: "/f" });

    expect(decoder.decode(await fs.read({ fd, length: 10, position: null }))).toBe("data");
    await fs.close({ fd });
    await expect(fs.read({ fd, length: 1, position: null })).rejects.toMatchObject({
      data: { code: "EBADF" },
    });
  });
});
