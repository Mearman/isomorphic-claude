import nodeFs, { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pause, pollUntil } from "providers-contract/polling.ts";
import { createNodeProvider } from "provider-node/node-provider.ts";
import { currentProvider, installProvider } from "../provider.ts";
import type { InstalledProvider } from "../provider.ts";
import fs from "../fs.ts";

/** What a watcher told its listener. */
type Heard = { event: string; filename: string }[];

let root = "";
let before: InstalledProvider | undefined;
let node: ReturnType<typeof createNodeProvider> | undefined;

beforeAll(() => {
  before = currentProvider();
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "shim-watch-")));
  node = createNodeProvider({ root, allowExec: false });
  installProvider({ sync: node.sync, async: node.async });
});

afterAll(() => {
  node?.endConnection();
  if (before !== undefined) installProvider(before);
  rmSync(root, { recursive: true, force: true });
});

/** The time a host whose watcher starts asynchronously (macOS) needs before a change is seen. */
const SETTLE_MS = 250;

describe("fs.watch and fs.watchFile over the provider's watch", () => {
  it("fs.watch emits change when another connection writes", async () => {
    const file = path.join(root, "watched.txt");
    writeFileSync(file, "one");
    const heard: Heard = [];
    const watcher = fs.watch(file, (event, filename) => {
      heard.push({ event, filename });
    });
    await pause(SETTLE_MS);
    // Another process, not the shim, changes the file on the machine the provider serves.
    writeFileSync(file, "two");
    await pollUntil(
      () => heard.length,
      (count) => count > 0,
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
    await pause(SETTLE_MS);
    writeFileSync(path.join(dir, "inner", "leaf.txt"), "x");
    await pollUntil(
      () => heard.some((entry) => entry.filename === path.join("inner", "leaf.txt")),
      (seen) => seen,
    );
    watcher.close();

    expect(heard.some((entry) => entry.filename === path.join("inner", "leaf.txt"))).toBe(true);
  });

  it("close stops a watcher", async () => {
    const file = path.join(root, "closed.txt");
    writeFileSync(file, "one");
    const heard: Heard = [];
    const watcher = fs.watch(file, (event, filename) => {
      heard.push({ event, filename });
    });
    let closes = 0;
    watcher.on("close", () => {
      closes += 1;
    });
    await pause(SETTLE_MS);
    watcher.close();
    watcher.close();
    writeFileSync(file, "two");
    await pause(SETTLE_MS);

    expect(heard).toEqual([]);
    expect(closes).toBe(1);
  });

  it("watching a path that does not exist throws ENOENT, as Node does", () => {
    expect(() => fs.watch(path.join(root, "absent"))).toThrow(/ENOENT/);
  });

  it("watchFile calls its listener when the file changes and unwatchFile stops it", async () => {
    const file = path.join(root, "polled.txt");
    writeFileSync(file, "one");
    const sizes: number[] = [];
    const listener = (current: Readonly<{ size: number }>): void => {
      sizes.push(current.size);
    };
    fs.watchFile(file, { interval: 20 }, listener);
    await pause(60);
    writeFileSync(file, "three");
    await pollUntil(
      () => sizes.length,
      (count) => count > 0,
    );
    fs.unwatchFile(file, listener);
    const heard = sizes.length;
    writeFileSync(file, "four!");
    await pause(100);

    expect(sizes[0]).toBe(5);
    expect(sizes).toHaveLength(heard);
  });

  it("watchFile returns the path's watcher, the same for every listener, and unwatchFile stops it, as Node's does", async () => {
    const file = path.join(root, "kept.txt");
    writeFileSync(file, "one");
    const shapes = await Promise.all(
      [fs, nodeFs].map(async (implementation) => {
        const first = implementation.watchFile(file, { interval: 20 }, () => undefined);
        const second = implementation.watchFile(file, { interval: 20 }, () => undefined);
        let stopped = false;
        first.on("stop", () => {
          stopped = true;
        });
        implementation.unwatchFile(file);
        await pause(20);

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
