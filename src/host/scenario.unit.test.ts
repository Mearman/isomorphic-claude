import { describe, expect, it } from "vitest";
import {
  buildScenario,
  defaultOptions,
  STARTING_FILES,
  validateOptions,
  type Options,
} from "./scenario.ts";

const options = (change: Partial<Options>): Options => ({ ...defaultOptions, ...change });

describe("validateOptions", () => {
  it.each(["1024", "18081", "65535"])("accepts the port %s", (gateway) => {
    expect(validateOptions(options({ gateway })).ok).toBe(true);
  });

  it.each(["1023", "65536", "0", "-1", "8080.5", "abc", ""])("rejects the port %j", (gateway) => {
    expect(validateOptions(options({ gateway }))).toEqual({
      ok: false,
      message: "the gateway port is a number from 1024 to 65535",
    });
  });

  it("trims the model, defaults an empty effort to medium and an unusable limit to fifteen minutes", () => {
    expect(validateOptions(options({ model: " m ", effort: " ", limit: "x" }))).toEqual({
      ok: true,
      value: { port: 18081, model: "m", effort: "medium", minutes: 15 },
    });
  });
});

describe("buildScenario", () => {
  const input = {
    prompt: "hi",
    options: { port: 18081, model: "m", effort: "high", minutes: 2 },
    files: STARTING_FILES,
    sessionId: null,
    origin: "http://127.0.0.1:5173",
  };

  it("passes the CLI the arguments and environment of the earlier page", () => {
    const scenario = buildScenario(input);

    expect(scenario.args.slice(0, 4)).toEqual(["-p", "hi", "--output-format", "stream-json"]);
    expect(scenario.args).not.toContain("--resume");
    expect(scenario.env["ANTHROPIC_BASE_URL"]).toBe("http://127.0.0.1:5173/gw/18081");
    expect(scenario.env["CLAUDE_CODE_EFFORT_LEVEL"]).toBe("high");
    expect(scenario.timeoutMs).toBe(120_000);
    expect(scenario.cwd).toBe("/work");
  });

  it("resumes the conversation by its session id", () => {
    expect(buildScenario({ ...input, sessionId: "abc" }).args.slice(-2)).toEqual([
      "--resume",
      "abc",
    ]);
  });

  it("starts with the shim programs and the kept files, which win over the programs", () => {
    const { files } = buildScenario({ ...input, files: { "/work/a.txt": "x", "/bin/sh": "mine" } });

    expect(files["/usr/bin/cat"]).toBe("#!shim\n");
    expect(files["/work/a.txt"]).toBe("x");
    expect(files["/bin/sh"]).toBe("mine");
  });
});
