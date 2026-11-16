import { describe, expect, it } from "vitest";
import {
  SmokeBootError,
  SmokeExitError,
  SmokeOutputError,
  SmokeTimeoutError,
  smokeTest,
} from "./smoke.ts";

describe("smokeTest", () => {
  it("passes when --version printed a version and exited 0, and returns it", async () => {
    const calls: (readonly string[])[] = [];
    const version = await smokeTest({
      run: async (args) => {
        calls.push(args);

        return Promise.resolve({ exit: 0, stdout: "2.1.325 (Claude Code)\n" });
      },
    });
    expect(version).toBe("2.1.325");
    expect(calls).toEqual([["--version"]]);
  });

  it("accepts a prerelease version", async () => {
    await expect(
      smokeTest({ run: async () => Promise.resolve({ exit: 0, stdout: "3.0.0-beta.1\n" }) }),
    ).resolves.toBe("3.0.0-beta.1");
  });

  it("fails with SmokeExitError on a non-zero exit even if a version was printed", async () => {
    await expect(
      smokeTest({ run: async () => Promise.resolve({ exit: 1, stdout: "2.1.325\n" }) }),
    ).rejects.toThrow(SmokeExitError);
  });

  it("fails with SmokeOutputError when no version was printed", async () => {
    await expect(
      smokeTest({ run: async () => Promise.resolve({ exit: 0, stdout: "hello\n" }) }),
    ).rejects.toThrow(SmokeOutputError);
  });

  it("fails with SmokeOutputError when the version is not the expected one", async () => {
    await expect(
      smokeTest({
        expectedVersion: "2.1.325",
        run: async () => Promise.resolve({ exit: 0, stdout: "2.0.0\n" }),
      }),
    ).rejects.toThrow(/expected 2.1.325/);
  });

  it("fails with SmokeTimeoutError and aborts the run when it does not exit in time", async () => {
    let aborted = false;
    await expect(
      smokeTest({
        timeoutMs: 20,
        run: async (_args, { signal }) =>
          new Promise(() => {
            signal.addEventListener("abort", () => {
              aborted = true;
            });
          }),
      }),
    ).rejects.toThrow(SmokeTimeoutError);
    expect(aborted).toBe(true);
  });

  it("fails with SmokeBootError when the run itself throws", async () => {
    const failure = await smokeTest({
      run: async () => Promise.reject(new Error("frame failed")),
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SmokeBootError);
    expect(failure).toMatchObject({ message: "the bundle could not boot: frame failed" });
  });

  it("does not leave the timer running after a pass", async () => {
    // A leaked 20 s timer would keep the test process alive and fire an unhandled rejection.
    await smokeTest({ run: async () => Promise.resolve({ exit: 0, stdout: "1.0.0" }) });
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
  });
});
