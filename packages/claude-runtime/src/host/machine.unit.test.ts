import { describe, expect, it } from "vitest";
import { machineOf, memoryMachine, onMachine } from "./machine.ts";
import { scenarioSchema } from "./protocol.ts";

const TOKEN = "machine-test-throwaway-token";

describe("machineOf", () => {
  it("is the in-memory machine unless a sandbox agent is chosen", () => {
    expect(machineOf(memoryMachine, "http://127.0.0.1:5173")).toBeUndefined();
    expect(
      machineOf({ kind: "memory", port: "41234", token: TOKEN }, "http://127.0.0.1:5173"),
    ).toBeUndefined();
  });

  it("reaches the agent through the page's own relay, with the token kept out of the address", () => {
    const machine = machineOf(
      { kind: "remote", port: "41234", token: ` ${TOKEN} ` },
      "http://127.0.0.1:5173",
    );

    expect(machine).toEqual({
      kind: "remote",
      url: "ws://127.0.0.1:5173/agent/41234",
      token: TOKEN,
    });
    expect(typeof machine === "object" && machine.url.includes(TOKEN)).toBe(false);
    expect(
      machineOf({ kind: "remote", port: "41234", token: TOKEN }, "https://page.example"),
    ).toEqual({ kind: "remote", url: "wss://page.example/agent/41234", token: TOKEN });
  });

  it.each(["", "80", "1023", "65536", "4123.5", "abc"])(
    "refuses the port %j with the range it must be in",
    (port) => {
      expect(machineOf({ kind: "remote", port, token: TOKEN }, "http://127.0.0.1:5173")).toBe(
        "the sandbox agent port is a number from 1024 to 65535",
      );
    },
  );

  it("refuses an empty token", () => {
    expect(machineOf({ kind: "remote", port: "41234", token: "  " }, "http://127.0.0.1:5173")).toBe(
      "enter the sandbox agent's token, or choose the in-memory machine",
    );
  });
});

describe("the scenario's machine", () => {
  const base = {
    args: [],
    env: {},
    files: {},
    cwd: "/work",
    timeoutMs: 1,
    bundleUrl: "blob:x",
    assets: {},
  };

  it("is optional, and when given names an agent with a token", () => {
    expect(scenarioSchema.safeParse(base).success).toBe(true);
    expect(
      scenarioSchema.safeParse({
        ...base,
        machine: { kind: "remote", url: "ws://127.0.0.1:1/agent/41234", token: TOKEN },
      }).success,
    ).toBe(true);
    expect(
      scenarioSchema.safeParse({
        ...base,
        machine: { kind: "remote", url: "ws://127.0.0.1:1/agent/41234", token: "" },
      }).success,
    ).toBe(false);
  });
});

describe("onMachine", () => {
  const scenario = {
    args: ["-p", "hi"],
    env: {
      HOME: "/home/user",
      PATH: "/usr/bin",
      SHELL: "/bin/bash",
      USER: "user",
      ANTHROPIC_MODEL: "m",
    },
    files: { "/work/a.txt": "a" },
    cwd: "/work",
    timeoutMs: 1,
    bundleUrl: "blob:x",
    assets: {},
  };
  const host = {
    cwd: "/srv/sandbox/work",
    homedir: "/srv/sandbox",
    tmpdir: "/srv/sandbox/.tmp",
    username: "agent",
    env: { PATH: "/opt/bin:/usr/bin", SANDBOX_AGENT_TOKEN: TOKEN, OTHER: "x" },
  };

  it("runs in the agent's directory with its home, temporary directory, user and path", () => {
    const placed = onMachine(scenario, host);

    expect(placed.cwd).toBe("/srv/sandbox/work");
    expect(placed.env).toEqual({
      HOME: "/srv/sandbox",
      PATH: "/opt/bin:/usr/bin",
      SHELL: "/bin/bash",
      USER: "agent",
      TMPDIR: "/srv/sandbox/.tmp",
      CLAUDE_CODE_TMPDIR: "/srv/sandbox/.tmp",
      ANTHROPIC_MODEL: "m",
    });
    expect(
      onMachine(
        { ...scenario, env: { ...scenario.env, CLAUDE_CODE_TMPDIR: "/srv/sandbox/own" } },
        host,
      ).env["CLAUDE_CODE_TMPDIR"],
    ).toBe("/srv/sandbox/own");
  });

  it("takes nothing else of the agent's own environment, such as the token it was started with", () => {
    expect(JSON.stringify(onMachine(scenario, host))).not.toContain(TOKEN);
  });
});
