import nodeOs from "node:os";
import { describe, expect, it, vi } from "vitest";
import { currentProvider, installProvider } from "./provider.ts";
import * as shim from "./os.ts";

describe("os", () => {
  it("reports a fixed Linux host", () => {
    expect([shim.platform(), shim.type(), shim.arch(), shim.endianness()]).toEqual([
      "linux",
      "Linux",
      "x64",
      "LE",
    ]);
    expect(shim.hostname()).toBe("browser");
    expect(shim.devNull).toBe("/dev/null");
    expect(shim.loadavg()).toEqual([0, 0, 0]);
    expect(shim.networkInterfaces()).toEqual({});
    expect(shim.default.platform).toBe(shim.platform);
  });

  it("matches Node in shape, and in value where the answer does not depend on the host", () => {
    expect(shim.EOL).toBe(nodeOs.EOL);
    expect(shim.endianness()).toBe(nodeOs.endianness());
    expect(Number.isInteger(shim.availableParallelism())).toBe(true);
    expect(shim.availableParallelism()).toBeGreaterThan(0);
    expect(shim.cpus().length).toBeGreaterThan(0);
    expect(Object.keys(shim.cpus()[0] ?? {})).toEqual(Object.keys(nodeOs.cpus()[0] ?? {}));
    expect(Object.keys(shim.userInfo()).sort()).toEqual(Object.keys(nodeOs.userInfo()).sort());
    expect(shim.getPriority()).toBeTypeOf("number");
    expect(shim.uptime()).toBeTypeOf("number");
    expect(shim.totalmem()).toBeGreaterThan(shim.freemem());
  });

  it("takes the home directory from the process environment", () => {
    vi.stubEnv("HOME", "/somewhere");
    expect(shim.homedir()).toBe("/somewhere");
    expect(shim.userInfo().homedir).toBe("/somewhere");
    vi.stubEnv("HOME", "");
    expect(shim.homedir()).toBe("/home/user");
    vi.unstubAllEnvs();
  });

  it("takes the temporary directory from the environment, else from the host", () => {
    vi.stubEnv("TMPDIR", "/scratch/");
    expect(shim.tmpdir()).toBe("/scratch");
    vi.stubEnv("TMPDIR", "");
    vi.stubEnv("TMP", "");
    vi.stubEnv("TEMP", "");
    expect(shim.tmpdir()).toBe("/tmp");
    vi.unstubAllEnvs();
  });

  it("reports the facts of the provider it runs against", () => {
    const real = currentProvider();
    installProvider({
      ...real,
      sync: {
        ...real.sync,
        process: {
          info: () => ({
            ...real.sync.process.info({}),
            platform: "darwin",
            arch: "arm64",
            hostname: "sandbox",
            cpuCount: 7,
          }),
        },
      },
    });
    try {
      expect([shim.platform(), shim.type(), shim.machine(), shim.hostname()]).toEqual([
        "darwin",
        "Darwin",
        "arm64",
        "sandbox",
      ]);
      expect(shim.availableParallelism()).toBe(7);
      expect(shim.cpus()).toHaveLength(7);
    } finally {
      installProvider(real);
    }
  });
});
