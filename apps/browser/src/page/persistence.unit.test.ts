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

/** Writes a file straight into the session through connection `index`, as a CLI run does. */
async function put(index: number, path: string, text: string): Promise<void> {
  const writer = opened[index];
  if (writer === undefined) throw new Error("no such connection");
  await writer.fs.mkdir({ path: path.slice(0, path.lastIndexOf("/")), recursive: true });
  await writer.fs.writeFile({ path, data: new TextEncoder().encode(text), flag: "w" });
}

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
  it("keeps turns and the conversation id for the next load and reads the files the run wrote", async () => {
    const [first, second] = await tabs();
    await open(first);
    await put(0, "/work/a.txt", "alpha");
    await put(0, "/home/user/.claude/projects/s.jsonl", "{}");
    await first.save({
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
    await open(second);
    const heard: string[] = [];
    const stop = second.watch(() => {
      heard.push("changed");
    });
    await put(0, "/tmp/noise.txt", "x");
    await put(0, "/home/user/.claude/settings.json", "{}");
    await pause();

    expect(heard).toEqual([]);

    await put(0, "/work/made.txt", "made");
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
    await a.save({ turns: prompts.map((prompt) => turn(prompt)), sessionId: null });

    expect((await b.load()).turns.map((t) => t.prompt)).toEqual(prompts);
  });

  it("two tabs saving at once each keep their own turn", async () => {
    const [a, b] = await tabs();
    await Promise.all([open(a), open(b)]);
    await Promise.all([
      a.save({ turns: [turn("from a")], sessionId: null }),
      b.save({ turns: [turn("from b")], sessionId: null }),
    ]);

    expect((await a.load()).turns.map((t) => t.prompt).sort()).toEqual(["from a", "from b"]);
  });

  it("saves that overlap leave the conversation id as the last save set it", async () => {
    const [a] = await tabs();
    await open(a);
    // The page saves a finished run and a new conversation back to back, without waiting for the first.
    await Promise.all([
      a.save({ turns: [turn("first")], sessionId: "abc" }),
      a.save({ turns: [], sessionId: null }),
    ]);

    expect((await a.load()).sessionId).toBeNull();
  });

  it("a save never writes, overwrites or removes a file, whatever the tab last saw", async () => {
    const [a] = await tabs();
    await open(a);
    await put(0, "/work/edited.txt", "first");
    await put(0, "/work/removed-by-run.txt", "x");
    const seen = await a.load();
    a.adopt(seen);
    // A run changes and removes files after the tab read them.
    await put(0, "/work/edited.txt", "second");
    await opened[0]?.fs.rm({ path: "/work/removed-by-run.txt", recursive: false, force: true });
    await a.save({ turns: [turn("t")], sessionId: "id" });

    expect((await a.load()).files).toEqual({ "/work/edited.txt": "second" });
  });

  it("seed writes the starting files into an empty session and into no other", async () => {
    const [a] = await tabs();
    await open(a);
    await a.seed({ "/work/start.txt": "start" });
    await opened[0]?.fs.rm({ path: "/work/start.txt", recursive: false, force: true });
    await put(0, "/work/mine.txt", "mine");
    await a.seed({ "/work/start.txt": "start" });

    expect((await a.load()).files).toEqual({ "/work/mine.txt": "mine" });
  });

  it("replaceFiles makes the kept files exactly the ones given", async () => {
    const [a] = await tabs();
    await put(0, "/work/old.txt", "old");
    await put(0, "/home/user/.claude/projects/s.jsonl", "{}");
    await a.replaceFiles({ "/work/a.txt": "alpha" });

    expect((await a.load()).files).toEqual({ "/work/a.txt": "alpha" });
  });

  it("a load skips a file, a directory and a turn that vanish between being listed and read", async () => {
    const [a] = await tabs();
    await open(a);
    await put(0, "/work/stays", "s");
    await put(0, "/work/goes", "g");
    await put(0, "/work/gone-dir/inner", "i");
    await a.save({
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
          await real.fs.rm({ path: "/work/goes", recursive: false, force: true });
          await real.fs.rm({ path: "/work/gone-dir", recursive: true, force: true });
          await a.save({ turns: [turn("kept")], sessionId: null });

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
    await a.save({ turns: [turn("x")], sessionId: null });

    await expect.poll(() => calls).toBeGreaterThan(0);
  });
});
