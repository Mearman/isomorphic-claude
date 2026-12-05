import nodeFs, { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { pollUntil } from "providers-contract/polling.ts";
import { createNodeProvider } from "provider-node/node-provider.ts";
import { currentProvider, installProvider } from "../provider.ts";
import type { InstalledProvider } from "../provider.ts";
import fs from "../fs.ts";

/** What a watcher told its listener. */
type Heard = { event: string; filename: string }[];

const PROBE_INTERVAL_TICKS = 20;
const WATCH_FILE_INTERVAL_MS = 20;
const AFTER_UNWATCH_ADVANCE_MS = 100;

let root = "";
let before: InstalledProvider | undefined;
let node: ReturnType<typeof createNodeProvider> | undefined;

beforeAll(() => {
  before = currentProvider();
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "shim-watch-")));
  node = createNodeProvider({ root, allowExec: false });
  installProvider({ sync: node.sync, async: node.async });
});

afterEach(() => {
  vi.useRealTimers();
});

afterAll(() => {
  node?.endConnection();
  if (before !== undefined) installProvider(before);
  rmSync(root, { recursive: true, force: true });
});

/** Re-triggers `trigger` periodically while waiting for `heard` to reflect the change, eliminating blind startup sleeps. */
async function triggerUntilSeen(
  trigger: (tick: number) => void,
  heard: () => boolean,
): Promise<void> {
  let tick = 0;
  await pollUntil(
    () => {
      if (tick % PROBE_INTERVAL_TICKS === 0) trigger(tick);
      tick += 1;

      return heard();
    },
    (seen) => seen,
  );
}

describe("fs.watch and fs.watchFile over the provider's watch", () => {
  it("fs.watch emits change when another connection writes", async () => {
    const file = path.join(root, "watched.txt");
    writeFileSync(file, "one");
    const heard: Heard = [];
    const watcher = fs.watch(file, (event, filename) => {
      heard.push({ event, filename });
    });
    // Another process, not the shim, changes the file on the machine the provider serves.
    await triggerUntilSeen(
      (tick) => {
        writeFileSync(file, `two-${String(tick)}`);
      },
      () => heard.length > 0,
    );
    watcher.close();

    expect(heard[0]).toEqual({ event: "change", filename: "watched.txt" });
  });

  it("a recursive watch of a directory names what changed below it, relative to it", async () => {
    const dir = path.join(root, "tree");
    mkdirSync(path.join(dir, "inner"), { recursive: true });
    const heard: Heard = [];
    const watcher = fs.watch(dir, { recursive: true }, (event, filename) => {
      heard.push({ event, filename });
    });
    const leaf = path.join(dir, "inner", "leaf.txt");
    await triggerUntilSeen(
      (tick) => {
        writeFileSync(leaf, `x-${String(tick)}`);
      },
      () => heard.some((entry) => entry.filename === path.join("inner", "leaf.txt")),
    );
    watcher.close();

    expect(heard.some((entry) => entry.filename === path.join("inner", "leaf.txt"))).toBe(true);
  });

  it("close stops a watcher", async () => {
    const file = path.join(root, "closed.txt");
    writeFileSync(file, "one");
    const heard: Heard = [];
    const probeHeard: Heard = [];
    const watcher = fs.watch(file, (event, filename) => {
      heard.push({ event, filename });
    });
    const probe = fs.watch(file, (event, filename) => {
      probeHeard.push({ event, filename });
    });
    let closes = 0;
    watcher.on("close", () => {
      closes += 1;
    });
    await triggerUntilSeen(
      (tick) => {
        writeFileSync(file, `warm-${String(tick)}`);
      },
      () => heard.length > 0 && probeHeard.length > 0,
    );
    watcher.close();
    watcher.close();
    const countBeforeClose = heard.length;
    const probeBefore = probeHeard.length;
    await triggerUntilSeen(
      (tick) => {
        writeFileSync(file, `two-${String(tick)}`);
      },
      () => probeHeard.length > probeBefore,
    );
    probe.close();

    expect(heard).toHaveLength(countBeforeClose);
    expect(closes).toBe(1);
  });

  it("watching a path that does not exist throws ENOENT, as Node does", () => {
    expect(() => fs.watch(path.join(root, "absent"))).toThrow(/ENOENT/);
  });

  it("watchFile calls its listener when the file changes and unwatchFile stops it", () => {
    vi.useFakeTimers();
    const file = path.join(root, "polled.txt");
    writeFileSync(file, "one");
    const sizes: number[] = [];
    const listener = (current: Readonly<{ size: number }>): void => {
      sizes.push(current.size);
    };
    fs.watchFile(file, { interval: WATCH_FILE_INTERVAL_MS }, listener);
    writeFileSync(file, "three");
    vi.advanceTimersByTime(WATCH_FILE_INTERVAL_MS);
    fs.unwatchFile(file, listener);
    const heard = sizes.length;
    writeFileSync(file, "four!");
    vi.advanceTimersByTime(AFTER_UNWATCH_ADVANCE_MS);

    expect(sizes[0]).toBe(5);
    expect(sizes).toHaveLength(heard);
  });

  it("watchFile returns the path's watcher, the same for every listener, and unwatchFile stops it, as Node's does", async () => {
    const file = path.join(root, "kept.txt");
    writeFileSync(file, "one");
    const shapes = await Promise.all(
      [fs, nodeFs].map(async (implementation) => {
        const first = implementation.watchFile(
          file,
          { interval: WATCH_FILE_INTERVAL_MS },
          () => undefined,
        );
        const second = implementation.watchFile(
          file,
          { interval: WATCH_FILE_INTERVAL_MS },
          () => undefined,
        );
        let stopped = false;
        first.on("stop", () => {
          stopped = true;
        });
        implementation.unwatchFile(file);
        await pollUntil(
          () => stopped,
          (done) => done,
        );

        return {
          same: first === second,
          ref: first.ref() === first,
          unref: first.unref() === first,
          stopped,
        };
      }),
    );

    expect(shapes[0]).toEqual(shapes[1]);
    expect(shapes[0]).toEqual({ same: true, ref: true, unref: true, stopped: true });
  });
});
