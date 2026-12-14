import path from "node:path";
import { PassThrough } from "node:stream";
import { gunzipSync as nodeGunzip, gzipSync as nodeGzip, zstdCompressSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { CellSegmenter } from "./cell-segmenter.ts";
import { createBunGlobal, installBunShim, webStream } from "./bun-shim.ts";

const bun = createBunGlobal();
const WIDE_CHARACTER_WIDTH = 2;

describe("the Bun global", () => {
  it("measures, strips, slices and wraps text with ANSI sequences", () => {
    expect(bun.stringWidth("abc")).toBe(3);
    expect(bun.stringWidth("漢")).toBe(WIDE_CHARACTER_WIDTH);
    expect(bun.stripANSI("\u001B[31mred\u001B[39m")).toBe("red");
    expect(bun.sliceAnsi("hello", 1, 3)).toBe("el");
    expect(bun.wrapAnsi("aaa bbb", 3)).toBe("aaa\nbbb");
  });

  it("reads standard input as a web stream that carries each write and closes when the input ends", async () => {
    const input = new PassThrough();
    const reader = webStream(input).getReader();
    input.write('{"type":"user"}\n');
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe('{"type":"user"}\n');
    input.end();
    expect((await reader.read()).done).toBe(true);
  });

  it("compares versions and parses and writes YAML", () => {
    expect(bun.semver.satisfies("1.2.3", "^1.0.0")).toBe(true);
    expect(bun.semver.satisfies("2.0.0", "^1.0.0")).toBe(false);
    expect(bun.semver.order("1.0.0", "1.0.1")).toBeLessThan(0);
    expect(bun.YAML.parse("a: [1, 2]")).toEqual({ a: [1, 2] });
    expect(bun.YAML.stringify({ a: { b: 1 } }, null, 4)).toBe("a:\n    b: 1\n");
  });

  it("gzips and gunzips as Bun does, in the format Node's zlib reads and writes", () => {
    const text = "telemetry batch ".repeat(64);
    const zipped = bun.gzipSync(text);
    expect(nodeGunzip(zipped).toString("utf8")).toBe(text);
    expect(new TextDecoder().decode(bun.gunzipSync(nodeGzip(text)))).toBe(text);
    expect(
      new TextDecoder().decode(bun.gunzipSync(bun.gzipSync(new TextEncoder().encode(text)))),
    ).toBe(text);
  });

  it("hashes stably to a 64-bit value that depends on data and seed", () => {
    expect(bun.hash("a")).toBe(bun.hash("a"));
    expect(bun.hash("a")).not.toBe(bun.hash("b"));
    expect(bun.hash("a", 1)).not.toBe(bun.hash("a"));
    expect(bun.hash(new TextEncoder().encode("a"))).toBe(bun.hash("a"));
    expect(bun.hash("a")).toBeLessThan(2n ** 64n);
  });

  it("finds an executable on a given PATH and reports a missing one as null", () => {
    expect(
      bun.which(path.basename(process.execPath), { PATH: path.dirname(process.execPath) }),
    ).toBe(process.execPath);
    expect(bun.which("no-such-command-here", { PATH: path.dirname(process.execPath) })).toBeNull();
  });

  it("checks a command given as a path where it is, without searching PATH", () => {
    expect(bun.which(process.execPath, { PATH: "/nowhere" })).toBe(process.execPath);
    expect(
      bun.which(path.join(path.dirname(process.execPath), "no-such-command-here"), {
        PATH: path.dirname(process.execPath),
      }),
    ).toBeNull();
  });

  it("compares deeply", () => {
    expect(bun.deepEquals({ a: [1] }, { a: [1] })).toBe(true);
    expect(bun.deepEquals({ a: [1] }, { a: [2] })).toBe(false);
  });

  it("reads a file lazily", async () => {
    const file = bun.file(import.meta.filename);
    await expect(file.exists()).resolves.toBe(true);
    await expect(file.text()).resolves.toContain("the Bun global");
    await expect(bun.file("/no/such/file").exists()).resolves.toBe(false);
  });

  it("starts a process under the name it is given and reads its output as text, as Bun's streams do", async () => {
    const child = bun.spawn([process.execPath, "-e", "process.stdout.write(process.argv0)"], {
      argv0: "rg",
    });

    await expect(child.stdout?.text()).resolves.toBe("rg");
    await expect(child.exited).resolves.toBe(0);
  });

  it("spawns a process and reports its output and exit code", async () => {
    const child = bun.spawn([process.execPath, "-e", "process.stdout.write('hi')"]);
    const text = await new Response(child.stdout).text();
    await expect(child.exited).resolves.toBe(0);
    expect(text).toBe("hi");
  });

  it("kills a spawned process with killSignal once its timeout passes, as Bun does", async () => {
    const child = bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 30000)"], {
      timeout: 200,
      killSignal: "SIGINT",
    });
    await child.exited;

    expect(child.signalCode).toBe("SIGINT");
  });

  it("kills a spawned process when its abort signal fires, as Bun does", async () => {
    const controller = new AbortController();
    const child = bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 30000)"], {
      signal: controller.signal,
    });
    controller.abort();
    await child.exited;

    expect(child.signalCode).toBe("SIGTERM");
  });

  it("defaults isStandaloneExecutable to false and ant to absent until BunInit provides them", async () => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
      asked.push(`${init?.method ?? "GET"} ${typeof input === "string" ? input : "a request"}`);

      return Promise.resolve(new Response("relayed"));
    });
    try {
      const reply = await new bun.FetchSession().fetch("https://api.example.com/v1/messages", {
        method: "POST",
      });

      expect(bun.isStandaloneExecutable).toBe(false);
      expect(() => {
        const ant: unknown = Reflect.get(bun, "ant");
        if (typeof ant === "function") Reflect.apply(ant, undefined, []);
      }).toThrow("Bun.ant is not available in the browser shim");
      expect(await reply.text()).toBe("relayed");
      expect(asked).toEqual(["POST https://api.example.com/v1/messages"]);

      vi.stubGlobal("__BUN_INIT", { isStandaloneExecutable: true, ant: { CellSegmenter } });
      const configured = installBunShim();
      expect(configured.isStandaloneExecutable).toBe(true);
      expect(configured.ant?.CellSegmenter).toBe(CellSegmenter);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("gives each request of a session the TLS options the session was made with, unless the request names its own", async () => {
    const seen: unknown[] = [];
    vi.stubGlobal("fetch", async (_input: unknown, init?: RequestInit) => {
      await Promise.resolve();
      seen.push(init === undefined ? undefined : Reflect.get(init, "tls"));

      return new Response("ok");
    });
    try {
      const session = new bun.FetchSession({ tls: { ca: "session-ca" } });
      await session.fetch("https://api.example.com/a");
      const own = { tls: { ca: "own" } };
      await session.fetch("https://api.example.com/b", { ...own, method: "GET" });
      await new bun.FetchSession().fetch("https://api.example.com/c");

      expect(seen).toEqual([{ ca: "session-ca" }, { ca: "own" }, undefined]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("makes every other member a function that throws an error naming it", () => {
    const serve: unknown = Reflect.get(bun, "serve");
    if (typeof serve !== "function") {
      throw new TypeError("Bun.serve is not a function");
    }
    expect(() => {
      Reflect.apply(serve, undefined, []);
    }).toThrow("Bun.serve is not available in the browser shim");
    expect(Reflect.get(bun, "then")).toBeUndefined();
    expect(Reflect.get(bun, "diff")).toBeUndefined();
  });

  it("decompresses Zstandard frames synchronously and asynchronously into Buffers", async () => {
    const payload = "permission rules: allow read\n".repeat(4);
    const compressed = zstdCompressSync(Buffer.from(payload, "utf8"));

    const syncOut = bun.zstdDecompressSync(compressed);
    expect(Buffer.isBuffer(syncOut)).toBe(true);
    expect(syncOut.toString("utf8")).toBe(payload);

    const asyncOut = await bun.zstdDecompress(new Uint8Array(compressed));
    expect(Buffer.isBuffer(asyncOut)).toBe(true);
    expect(asyncOut.toString("utf8")).toBe(payload);
  });

  it("reports non-thenables as fulfilled and promises/thenables as pending via Bun.peek", () => {
    const plainNumber = 42;
    const plainObject = { ok: true };
    expect(bun.peek.status(plainNumber)).toBe("fulfilled");
    expect(bun.peek(plainNumber)).toBe(plainNumber);
    expect(bun.peek.status("ok")).toBe("fulfilled");
    expect(bun.peek("ok")).toBe("ok");
    expect(bun.peek.status(null)).toBe("fulfilled");
    expect(bun.peek(null)).toBeNull();
    expect(bun.peek.status(plainObject)).toBe("fulfilled");
    expect(bun.peek(plainObject)).toBe(plainObject);

    const pendingPromise = Promise.resolve("done");
    const customThenable = { then: () => undefined };
    expect(bun.peek.status(pendingPromise)).toBe("pending");
    expect(bun.peek(pendingPromise)).toBe(pendingPromise);
    expect(bun.peek.status(customThenable)).toBe("pending");
    expect(bun.peek(customThenable)).toBe(customThenable);
  });
});
