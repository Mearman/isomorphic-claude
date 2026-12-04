import { describe, expect, it, vi } from "vitest";
import { installEarlyProcess } from "./process-early.ts";
import { createProcess, installProcess, ProcessExit } from "./process.ts";
import type { InstallHost, ProcessHost } from "./process.ts";

/** Whether `value` has the `unref` of a Node timer. */
function isTimer(value: unknown): value is { unref: () => unknown } {
  return (
    typeof value === "object" &&
    value !== null &&
    "unref" in value &&
    typeof value.unref === "function"
  );
}

/** Resolves after `ms` milliseconds. */
async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Resolves on the next macrotask, after every pending microtask. */
async function settle(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

describe("createProcess", () => {
  it("reports argv, the executable, env and the working directory it is given", () => {
    const process = createProcess(
      {
        argv: ["node", "cli", "-p"],
        execPath: "/h/.local/bin/claude",
        env: { HOME: "/h" },
        cwd: "/start",
      },
      {},
    );
    expect(process.argv).toEqual(["node", "cli", "-p"]);
    expect(process.execPath).toBe("/h/.local/bin/claude");
    const { env } = process;
    expect(env["HOME"]).toBe("/h");
    expect(process.cwd()).toBe("/start");
    process.chdir("/elsewhere");
    expect(process.cwd()).toBe("/elsewhere");
  });

  it("defaults argv, env and the working directory", () => {
    const process = createProcess({}, {});
    expect(process.argv).toEqual(["node", "cli"]);
    expect(process.env).toEqual({});
    expect(process.cwd()).toBe("/work");
  });

  it("reports a fixed Linux Node", () => {
    const process = createProcess({}, {});
    expect(process.platform).toBe("linux");
    expect(process.version).toBe("v24.19.0");
    expect(process.versions.node).toBe("24.19.0");
    expect(process.versions.bun).toBe("1.4.4");
    expect(process.pid).toBe(1);
    expect(process.umask()).toBe(0o022);
    expect(Object.keys(process.memoryUsage()).sort()).toEqual(
      Object.keys(globalThis.process.memoryUsage()).sort(),
    );
    expect(process.hrtime()).toHaveLength(2);
    expect(process.hrtime.bigint()).toBeGreaterThan(0n);
    expect(process.uptime()).toBeGreaterThanOrEqual(0);
  });

  it("hrtime subtracts a previous reading", () => {
    const process = createProcess({}, {});
    const [seconds, nanoseconds] = process.hrtime([1, 0]);
    expect(Number.isInteger(seconds)).toBe(true);
    expect(Number.isInteger(nanoseconds)).toBe(true);
  });

  it("runs nextTick callbacks after the current code and before timers", async () => {
    const process = createProcess({}, {});
    const order: string[] = [];
    setTimeout(() => {
      order.push("timeout");
    }, 0);
    void Promise.resolve().then(() => order.push("promise"));
    process.nextTick((label: string) => order.push(label), "tick");
    order.push("sync");
    await settle();
    expect(order).toEqual(["sync", "promise", "tick", "timeout"]);
  });

  it("keeps the first exit, as Node does: a later exit from code that caught it changes nothing, and nothing written after it is seen", () => {
    const host: ProcessHost = {};
    const process = createProcess({}, host);
    const seen: unknown[] = [];
    process.on("exit", (code: unknown) => seen.push(code));
    try {
      try {
        process.exit(0);
      } catch {
        process.stderr.write("Couldn't do it");
        process.exit(1);
      }
    } catch (error) {
      expect(error).toMatchObject({ __exit: 0 });
    }
    expect(host.__EXIT).toBe(0);
    expect(seen).toEqual([0]);
    expect(host.__OUT?.stderr ?? "").toBe("");
  });

  it("exit records the code, emits exit and throws an error carrying __exit", () => {
    const host: ProcessHost = {};
    const process = createProcess({}, host);
    const seen: unknown[] = [];
    process.on("exit", (code: unknown) => seen.push(code));
    let thrown: unknown;
    try {
      process.exit(3);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProcessExit);
    expect(thrown).toMatchObject({ __exit: 3, message: "process.exit(3)" });
    expect(host.__EXIT).toBe(3);
    expect(process.exitCode).toBe(3);
    expect(seen).toEqual([3]);
  });

  it("exit defaults to code 0 and can be called unbound", () => {
    const host: ProcessHost = {};
    const { exit } = createProcess({}, host);
    expect(() => exit()).toThrow(expect.objectContaining({ __exit: 0 }));
    expect(host.__EXIT).toBe(0);
  });

  it("collects standard output and error in __OUT, keeping what the page already wrote", async () => {
    const host: ProcessHost = { __OUT: { stdout: "page;", stderr: "" } };
    const process = createProcess({}, host);
    process.stdout.write("out ");
    process.stdout.write(Buffer.from("more"));
    process.stderr.write("err");
    await settle();
    expect(host.__OUT).toEqual({ stdout: "page;out more", stderr: "err" });
    expect(process.stdout).toMatchObject({ isTTY: false, columns: 120, fd: 1 });
    expect(process.stderr).toMatchObject({ isTTY: false, fd: 2 });
  });

  it("creates __OUT when the page has not", () => {
    const host: ProcessHost = {};
    createProcess({}, host).stdout.write("x");
    expect(host.__OUT).toEqual({ stdout: "x", stderr: "" });
  });

  it("gives a process without a terminal an empty standard input", async () => {
    const process = createProcess({}, {});
    const chunks: unknown[] = [];
    const ended = new Promise<void>((resolve) => {
      process.stdin.on("end", () => {
        resolve();
      });
    });
    process.stdin.on("data", (chunk: unknown) => chunks.push(chunk));
    await ended;
    expect(chunks).toEqual([]);
    expect(process.stdin.isTTY).toBe(false);
  });

  it("keeps open standard input open until __STDIN_END, carrying what __STDIN_PUSH writes", async () => {
    const host: ProcessHost = {};
    const process = createProcess({ stdin: "open" }, host);
    const chunks: string[] = [];
    let ended = false;
    process.stdin.on("data", (chunk: unknown) => chunks.push(String(chunk)));
    process.stdin.on("end", () => {
      ended = true;
    });
    host.__STDIN_PUSH?.(new TextEncoder().encode('{"type":"user"}\n'));
    await settle();
    expect(chunks).toEqual(['{"type":"user"}\n']);
    expect(ended).toBe(false);
    expect(process.stdin.isTTY).toBe(false);
    host.__STDIN_END?.();
    await settle();
    expect(ended).toBe(true);
    expect(host.__TTY_RESIZE).toBeUndefined();
  });

  it("does not install terminal hooks without a terminal", () => {
    const host: ProcessHost = {};
    createProcess({}, host);
    expect(host.__STDIN_PUSH).toBeUndefined();
    expect(host.__STDIN_END).toBeUndefined();
    expect(host.__TTY_RESIZE).toBeUndefined();
  });
});

describe("terminal session", () => {
  it("sends output to __TTY_WRITE as bytes and reports the terminal size", () => {
    const written: string[] = [];
    const host: ProcessHost = {
      __TTY_WRITE: (bytes) => {
        written.push(Buffer.from(bytes).toString());
      },
    };
    const process = createProcess({ tty: { cols: 80, rows: 24 } }, host);
    process.stdout.write("hello");
    process.stderr.write("oops");
    expect(written).toEqual(["hello", "oops"]);
    expect(process.stdout).toMatchObject({ isTTY: true, fd: 1, columns: 80, rows: 24 });
    expect(process.stderr).toMatchObject({ isTTY: true, fd: 2 });
    expect("getWindowSize" in process.stdout && process.stdout.getWindowSize()).toEqual([80, 24]);
  });

  it("defaults the size and looks up __TTY_WRITE at each write", () => {
    const host: ProcessHost = {};
    const process = createProcess({ tty: {} }, host);
    expect(process.stdout).toMatchObject({ columns: 100, rows: 30 });
    process.stdout.write("dropped without a host");
    const written: string[] = [];
    host.__TTY_WRITE = (bytes) => {
      written.push(Buffer.from(bytes).toString());
    };
    process.stdout.write("kept");
    expect(written).toEqual(["kept"]);
  });

  it("delivers keystrokes from __STDIN_PUSH to standard input and supports raw mode", async () => {
    const host: ProcessHost = {};
    const process = createProcess({ tty: { cols: 80, rows: 24 } }, host);
    const keys: string[] = [];
    process.stdin.on("data", (chunk: unknown) => keys.push(String(chunk)));
    host.__STDIN_PUSH?.(new TextEncoder().encode("ab"));
    await settle();
    expect(keys).toEqual(["ab"]);
    expect(process.stdin).toMatchObject({ isTTY: true, fd: 0, isRaw: false });
    if ("isRaw" in process.stdin) {
      expect(process.stdin.setRawMode(true)).toBe(process.stdin);
      expect(process.stdin.isRaw).toBe(true);
    }
  });

  it("updates both outputs and emits resize on standard output when __TTY_RESIZE is called", () => {
    const host: ProcessHost = {};
    const process = createProcess({ tty: { cols: 80, rows: 24 } }, host);
    const resizes: number[] = [];
    process.stdout.on("resize", () => resizes.push(1));
    host.__TTY_RESIZE?.(120, 40);
    expect(process.stdout).toMatchObject({ columns: 120, rows: 40 });
    expect(process.stderr).toMatchObject({ columns: 120, rows: 40 });
    expect("getWindowSize" in process.stdout && process.stdout.getWindowSize()).toEqual([120, 40]);
    expect(resizes).toEqual([1]);
  });

  it("writes cursor and screen control sequences", () => {
    const written: string[] = [];
    const host: ProcessHost = {
      __TTY_WRITE: (bytes) => {
        written.push(Buffer.from(bytes).toString());
      },
    };
    const { stdout } = createProcess({ tty: { cols: 80, rows: 24 } }, host);
    if (!("cursorTo" in stdout)) throw new Error("expected a terminal");
    expect(stdout.cursorTo(2)).toBe(true);
    stdout.cursorTo(2, 4);
    stdout.moveCursor(-3, 2);
    stdout.clearLine(-1);
    stdout.clearLine(1);
    stdout.clearLine(0);
    stdout.clearScreenDown();
    expect(written).toEqual([
      "\u001B[3G",
      "\u001B[5;3H",
      "\u001B[3D",
      "\u001B[2B",
      "\u001B[1K",
      "\u001B[0K",
      "\u001B[2K",
      "\u001B[0J",
    ]);
    expect(stdout.hasColors()).toBe(true);
    expect(stdout.getColorDepth()).toBe(24);
  });
});

/** A page whose timers are the real ones, to install the process on. */
function fakePage(): InstallHost {
  return {
    process: undefined,
    global: undefined,
    Buffer: undefined,
    setTimeout: (handler, ms, ...args) => globalThis.setTimeout(handler, ms, ...args),
    clearTimeout: (id) => {
      globalThis.clearTimeout(id);
    },
    setInterval: (handler, ms, ...args) => globalThis.setInterval(handler, ms, ...args),
    clearInterval: (id) => {
      globalThis.clearInterval(id);
    },
    setImmediate: undefined,
    clearImmediate: undefined,
  };
}

describe("installProcess", () => {
  it("makes the process global and adds global and Buffer", () => {
    const page = fakePage();
    const process = createProcess({}, page);
    installProcess(page, process);
    expect(page.process).toBe(process);
    expect(page.global).toBe(page);
    expect(page.Buffer).toBe(Buffer);
  });

  it("leaves no XMLHttpRequest, as Node has none, even where the page has one", () => {
    const page = fakePage();
    Reflect.set(page, "XMLHttpRequest", globalThis.Request);
    installProcess(page, createProcess({}, page));
    expect(typeof Reflect.get(page, "XMLHttpRequest")).toBe("undefined");
  });

  it("logs lines prefixed with the time and cut to 200 characters", () => {
    const page = fakePage();
    installProcess(page, createProcess({}, page));
    page.__LOG?.("a".repeat(500));
    expect(page.__LOGS).toHaveLength(1);
    expect(page.__LOGS?.[0]).toMatch(/^\d+\.\d{2} a{200}$/);
  });

  it("logs each fetch and passes the call on", async () => {
    const calls: string[] = [];
    const page = fakePage();
    page.fetch = async (input) => {
      calls.push(input instanceof Request ? input.url : String(input));

      return Promise.resolve(new Response("ok"));
    };
    installProcess(page, createProcess({}, page));
    const response = await page.fetch("https://example.com/a", { method: "POST" });
    await page.fetch(new URL("https://example.com/b"));
    expect(await response.text()).toBe("ok");
    expect(calls).toEqual(["https://example.com/a", "https://example.com/b"]);
    expect(page.__LOGS?.map((line) => line.replace(/^\S+ /, ""))).toEqual([
      "fetch POST https://example.com/a",
      "fetch GET https://example.com/b",
    ]);
  });

  it("sends a body Bun's fetch would compress gzipped, as Bun does", async () => {
    const sent: Request[] = [];
    const page = fakePage();
    page.fetch = async (input, init) => {
      sent.push(new Request(input, init));

      return Promise.resolve(new Response("ok"));
    };
    installProcess(page, createProcess({}, page));
    const bunInit: RequestInit & { compress: string } = {
      method: "POST",
      body: "x".repeat(10_000),
      compress: "gzip",
    };
    await page.fetch("https://example.com/a", bunInit);
    const [request] = sent;

    expect(request?.headers.get("content-encoding")).toBe("gzip");
    expect((await request?.arrayBuffer())?.byteLength).toBeLessThan(10_000);
  });

  it("returns Node-style timer objects that clear and convert to the browser's id", async () => {
    const page = fakePage();
    installProcess(page, createProcess({}, page));
    const fired: string[] = [];
    const kept = page.setTimeout(() => {
      fired.push("kept");
    }, 1);
    const cleared = page.setTimeout(() => {
      fired.push("cleared");
    }, 1);
    expect(kept).toMatchObject({ hasRef: expect.any(Function) as unknown });
    expect(isTimer(kept) && kept.unref()).toBe(kept);
    Reflect.apply(page.clearTimeout, page, [cleared]);
    const interval = page.setInterval(() => {
      fired.push("tick");
    }, 1);
    await sleep(20);
    Reflect.apply(page.clearInterval, page, [interval]);
    const ticks = fired.filter((entry) => entry === "tick").length;
    await sleep(10);
    expect(fired.includes("kept")).toBe(true);
    expect(fired.includes("cleared")).toBe(false);
    expect(fired.filter((entry) => entry === "tick")).toHaveLength(ticks);
    expect(ticks).toBeGreaterThan(0);
  });

  it("runs setImmediate and clears it", async () => {
    const page = fakePage();
    installProcess(page, createProcess({}, page));
    const fired: string[] = [];
    const { setImmediate } = page;
    if (typeof setImmediate !== "function") throw new Error("setImmediate was not installed");
    Reflect.apply(setImmediate, page, [
      () => {
        fired.push("ran");
      },
    ]);
    await settle();
    expect(fired).toEqual(["ran"]);
  });
});

describe("installEarlyProcess", () => {
  it("installs a minimal process on a page that has none", () => {
    const page: { process?: unknown } = {};
    installEarlyProcess(page);
    expect(page.process).toMatchObject({ platform: "linux", version: "v24.19.0" });
  });

  it("leaves an existing process alone", () => {
    const existing = {};
    const page = { process: existing };
    installEarlyProcess(page);
    expect(page.process).toBe(existing);
  });

  it("gives the early process a working nextTick", async () => {
    const page: { process?: { nextTick: (callback: () => void) => void } } = {};
    installEarlyProcess(page);
    const ran = vi.fn();
    page.process?.nextTick(() => {
      ran();
    });
    await settle();
    expect(ran).toHaveBeenCalledOnce();
  });
});

describe("what a library reads to tell Node from a browser", () => {
  it("reads as [object process], as Node's process does, early and once installed", () => {
    const host: { process?: unknown } = {};
    installEarlyProcess(host);
    const nodeTag = Object.prototype.toString.call(globalThis.process);
    expect(Object.prototype.toString.call(host.process)).toBe(nodeTag);
    expect(Object.prototype.toString.call(createProcess({}, {}))).toBe(nodeTag);
  });
});
