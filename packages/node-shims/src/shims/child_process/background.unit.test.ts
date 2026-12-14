import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pause, pollUntil } from "providers-contract/polling.ts";
import { createNodeProvider } from "provider-node/node-provider.ts";
import { exec, execFile, spawn } from "../child_process.ts";
import type { ChildProcess } from "../child_process.ts";
import { createProcess } from "../process.ts";
import { currentProvider, installProvider } from "../provider.ts";
import type { InstalledProvider } from "../provider.ts";

let root = "";
let before: InstalledProvider | undefined;
let node: ReturnType<typeof createNodeProvider> | undefined;

beforeAll(() => {
  before = currentProvider();
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "shim-background-")));
  node = createNodeProvider({ root, allowExec: true });
  installProvider({ sync: node.sync, async: node.async });
});

afterAll(() => {
  node?.endConnection();
  if (before !== undefined) installProvider(before);
  rmSync(root, { recursive: true, force: true });
});

/** The text a child's standard output has delivered so far, and a way to wait for some of it. */
function watch(child: Readonly<ChildProcess>): {
  text: () => string;
  until: (part: string) => Promise<string>;
} {
  let text = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    text += chunk.toString("utf8");
  });

  return {
    text: () => text,
    until: async (part) =>
      pollUntil(
        () => text,
        (seen) => seen.includes(part),
      ),
  };
}

/** What a child's `exit` event reports. */
async function exited(child: Readonly<ChildProcess>): Promise<[number | null, string | null]> {
  return new Promise((resolve) => {
    child.once("exit", (code: number | null, signal: string | null) => {
      resolve([code, signal]);
    });
  });
}

describe("a program that runs on its own", () => {
  it("kill ends a running child", async () => {
    const child = spawn("sh", ["-c", "echo ready; sleep 30"], { cwd: root });
    const output = watch(child);
    const ended = exited(child);
    await output.until("ready");

    expect(child.kill()).toBe(true);

    expect(await ended).toEqual([null, "SIGTERM"]);
    expect(child.killed).toBe(true);
    expect(child.signalCode).toBe("SIGTERM");
    expect(child.kill()).toBe(false);
  });

  it("stdout arrives while the child runs", async () => {
    const child = spawn("sh", ["-c", "echo first; sleep 30; echo never"], { cwd: root });
    const output = watch(child);
    const ended = exited(child);
    await output.until("first\n");

    expect(child.exitCode).toBeNull();
    expect(output.text()).toBe("first\n");
    child.kill("SIGKILL");
    await ended;
    expect(output.text()).toBe("first\n");
  });

  it("stdin written after spawn reaches the child", async () => {
    const child = spawn("cat", [], { cwd: root });
    const output = watch(child);
    const ended = exited(child);
    await pause(50);
    child.stdin?.write("hello\n");
    await output.until("hello\n");

    expect(child.exitCode).toBeNull();
    child.stdin?.end("bye\n");

    expect(await ended).toEqual([0, null]);
    expect(output.text()).toBe("hello\nbye\n");
  });

  it("exec does not block the event loop", async () => {
    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
    }, 5);
    const result = await new Promise<{ error: Error | null; stdout: string }>((resolve) => {
      exec("echo done; sleep 0.3", { cwd: root }, (error, stdout) => {
        resolve({ error, stdout: String(stdout) });
      });
    });
    clearInterval(timer);

    expect(result).toEqual({ error: null, stdout: "done\n" });
    expect(ticks).toBeGreaterThan(5);
  });

  it("execFile kills a program that outlives its timeout and says so", async () => {
    const error = await new Promise<unknown>((resolve) => {
      execFile("sleep", ["30"], { cwd: root, timeout: 100 }, (failure) => {
        resolve(failure);
      });
    });

    expect(error).toMatchObject({ killed: true, signal: "SIGTERM", cmd: "sleep" });
  });

  it("kill reaches what the program started", async () => {
    const marker = path.join(root, "grandchild.pid");
    const child = spawn("sh", ["-c", `sleep 30 & echo $! > ${marker}; echo ready; wait`], {
      cwd: root,
    });
    const output = watch(child);
    const ended = exited(child);
    await output.until("ready");
    const grandchild = await pollUntil(
      () => (existsSync(marker) ? realReadNumber(marker) : Number.NaN),
      (value) => !Number.isNaN(value),
    );
    const alive = (): boolean => {
      try {
        process.kill(grandchild, 0);

        return true;
      } catch {
        return false;
      }
    };

    expect(alive()).toBe(true);
    child.kill("SIGKILL");
    await ended;

    expect(await pollUntil(alive, (running) => !running)).toBe(false);
  });

  it("process.kill reaches a child by its pid and by its group", async () => {
    const shimProcess = createProcess({}, {});
    const first = spawn("sh", ["-c", "echo ready; sleep 30"], { cwd: root });
    const second = spawn("sh", ["-c", "echo ready; sleep 30"], { cwd: root });
    const firstOutput = watch(first);
    const secondOutput = watch(second);
    const firstEnded = exited(first);
    const secondEnded = exited(second);
    await firstOutput.until("ready");
    await secondOutput.until("ready");

    expect(shimProcess.kill(first.pid, "SIGKILL")).toBe(true);
    expect(shimProcess.kill(-second.pid, "SIGTERM")).toBe(true);

    expect(await firstEnded).toEqual([null, "SIGKILL"]);
    expect(await secondEnded).toEqual([null, "SIGTERM"]);
  });

  it("a program killed before it starts never runs", async () => {
    const marker = path.join(root, "never-written");
    const child = spawn("sh", ["-c", `touch ${marker}`], { cwd: root });
    const ended = exited(child);

    expect(child.kill()).toBe(true);

    expect(await ended).toEqual([null, "SIGTERM"]);
    expect(existsSync(marker)).toBe(false);
  });

  it("kills a program with killSignal once its timeout passes, as Node's spawn does", async () => {
    const child = spawn("sleep", ["30"], { cwd: root, timeout: 200, killSignal: "SIGINT" });

    expect(await exited(child)).toEqual([null, "SIGINT"]);
  });

  it("leaves a program that ends within its timeout alone", async () => {
    const child = spawn("true", [], { cwd: root, timeout: 30_000 });

    expect(await exited(child)).toEqual([0, null]);
  });

  it("kills a program when its abort signal fires and reports an AbortError, as Node's spawn does", async () => {
    const controller = new AbortController();
    const child = spawn("sleep", ["30"], { cwd: root, signal: controller.signal });
    const failure = new Promise<unknown>((resolve) => {
      child.once("error", resolve);
    });
    const ended = exited(child);
    controller.abort();

    expect(await failure).toMatchObject({ name: "AbortError" });
    expect(await ended).toEqual([null, "SIGTERM"]);
  });

  it("never starts a program whose abort signal has already fired", async () => {
    const marker = path.join(root, "aborted-never-written");
    const child = spawn("sh", ["-c", `touch ${marker}`], {
      cwd: root,
      signal: AbortSignal.abort(),
    });
    const failure = new Promise<unknown>((resolve) => {
      child.once("error", resolve);
    });

    expect(await failure).toMatchObject({ name: "AbortError" });
    expect(await exited(child)).toEqual([null, "SIGTERM"]);
    expect(existsSync(marker)).toBe(false);
  });

  it("rejects a signal the provider does not carry", () => {
    const child = spawn("true", [], { cwd: root });

    expect(() => child.kill("SIGNOPE")).toThrow(/Unknown signal/);
  });
});

/** The number a file holds. */
function realReadNumber(file: string): number {
  return Number(
    new TextDecoder().decode(currentProvider().sync.fs.readFile({ path: file })).trim(),
  );
}
