import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { afterEach, describe, expect, it } from "vitest";
import { pause, pollUntil } from "providers-contract/polling.ts";
import { openSession } from "provider-idb/session.ts";
import type { IdbEnvironment, IdbProvider } from "provider-idb/session.ts";
import { createPageSession } from "./persistence.ts";
import type { PageSession, Snapshot } from "./persistence.ts";
import type { Turn } from "./state.ts";

const opened: IdbProvider[] = [];

/** Two connections to one fresh session, as two tabs hold them. */
async function tabs(): Promise<[PageSession, PageSession]> {
  const environment: IdbEnvironment = { indexedDB: new IDBFactory(), keyRange: IDBKeyRange };
  const providers = await Promise.all([
    openSession("s", { environment }),
    openSession("s", { environment }),
  ]);
  opened.push(...providers);

  return [createPageSession(providers[0]), createPageSession(providers[1])];
}

const turn = (prompt: string, extra: Partial<Turn> = {}): Turn => ({
  prompt,
  stdout: `reply to ${prompt}`,
  stderr: "",
  stopped: false,
  ...extra,
});

/** Loads the session and adopts what was read, as the page does when it is idle. */
async function open(session: Readonly<PageSession>): Promise<Snapshot> {
  const snapshot = await session.load();
  session.adopt(snapshot);

  return snapshot;
}

afterEach(() => {
  for (const provider of opened.splice(0)) provider.disconnect();
});

describe("a stored page session", () => {
  it("keeps files, turns and the conversation id for the next load", async () => {
    const [first, second] = await tabs();
    await open(first);
    await first.save({
      files: { "/work/a.txt": "alpha", "/home/user/.claude/projects/s.jsonl": "{}" },
      turns: [turn("one"), turn("two", { stopped: true })],
      sessionId: "abc",
    });
    const read = await second.load();

    expect(read.files).toEqual({
      "/work/a.txt": "alpha",
      "/home/user/.claude/projects/s.jsonl": "{}",
    });
    expect(read.turns.map((t) => [t.prompt, t.stopped])).toEqual([
      ["one", false],
      ["two", true],
    ]);
    expect(read.sessionId).toBe("abc");
  });

  it("shows and announces what a process writes under the kept directories and nothing else", async () => {
    const [, second] = await tabs();
    const writer = opened[0];
    if (writer === undefined) throw new Error("no connection was opened");
    await open(second);
    const heard: string[] = [];
    const stop = second.watch(() => {
      heard.push("changed");
    });
    const put = async (path: string, text: string): Promise<void> => {
      await writer.fs.mkdir({ path: path.slice(0, path.lastIndexOf("/")), recursive: true });
      await writer.fs.writeFile({ path, data: new TextEncoder().encode(text), flag: "w" });
    };
    await put("/tmp/noise.txt", "x");
    await put("/home/user/.claude/settings.json", "{}");
    await pause();

    expect(heard).toEqual([]);

    await put("/work/made.txt", "made");
    await pollUntil(
      async () => Promise.resolve(heard.length),
      (count) => count > 0,
    );

    expect((await second.load()).files).toEqual({ "/work/made.txt": "made" });
    stop();
  });

  it("keeps the order of many turns created by one save, whatever the clock does", async () => {
    const [a, b] = await tabs();
    await open(a);
    const prompts = Array.from({ length: 40 }, (_unused, index) => `turn ${String(index)}`);
    await a.save({ files: {}, turns: prompts.map((prompt) => turn(prompt)), sessionId: null });

    expect((await b.load()).turns.map((t) => t.prompt)).toEqual(prompts);
  });

  it("two tabs saving at once each keep their own turn and the files of both", async () => {
    const [a, b] = await tabs();
    await Promise.all([open(a), open(b)]);
    await Promise.all([
      a.save({ files: { "/work/from-a": "a" }, turns: [turn("from a")], sessionId: null }),
      b.save({ files: { "/work/from-b": "b" }, turns: [turn("from b")], sessionId: null }),
    ]);
    const read = await a.load();

    expect(Object.keys(read.files).sort()).toEqual(["/work/from-a", "/work/from-b"]);
    expect(read.turns.map((t) => t.prompt).sort()).toEqual(["from a", "from b"]);
  });

  it("a tab does not remove a file it never took in", async () => {
    const [a, b] = await tabs();
    await Promise.all([open(a), open(b)]);
    await a.save({ files: { "/work/new-from-a": "x" }, turns: [], sessionId: null });
    // b read the new file while it was busy, and did not adopt it: its own result lacks it.
    await b.load();
    await b.save({ files: { "/work/from-b": "y" }, turns: [], sessionId: null });

    expect(Object.keys((await a.load()).files).sort()).toEqual([
      "/work/from-b",
      "/work/new-from-a",
    ]);
  });

  it("a tab removes a file its own run removed and a turn that was reset away", async () => {
    const [a] = await tabs();
    await open(a);
    await a.save({
      files: { "/work/gone": "x", "/work/kept": "y" },
      turns: [turn("t")],
      sessionId: "id",
    });
    await a.save({ files: { "/work/kept": "y" }, turns: [], sessionId: null });
    const read = await a.load();

    expect(read).toMatchObject({ files: { "/work/kept": "y" }, turns: [], sessionId: null });
  });

  it("a load skips a file, a directory and a turn that vanish between being listed and read", async () => {
    const [a] = await tabs();
    await open(a);
    await a.save({
      files: { "/work/stays": "s", "/work/goes": "g", "/gone-dir/inner": "i" },
      turns: [turn("kept"), turn("lost")],
      sessionId: "id",
    });
    const real = opened[1];
    if (real === undefined) throw new Error("the second connection is missing");
    const removing: IdbProvider = {
      ...real,
      fs: {
        ...real.fs,
        readFile: async (request) => {
          // Another connection removes every file after this one listed it.
          await a.save({ files: { "/work/stays": "s" }, turns: [turn("kept")], sessionId: null });

          return real.fs.readFile(request);
        },
      },
    };
    const read = await createPageSession(removing).load();

    expect(read.files["/work/stays"]).toBe("s");
    expect(read.turns.map((t) => t.prompt)).toContain("kept");
  });

  it("tells a watcher in the other tab after a write", async () => {
    const [a, b] = await tabs();
    await Promise.all([open(a), open(b)]);
    let calls = 0;
    b.watch(() => {
      calls += 1;
    });
    await a.save({ files: { "/work/x": "1" }, turns: [], sessionId: null });

    await expect.poll(() => calls).toBeGreaterThan(0);
  });
});
