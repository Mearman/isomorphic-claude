import { describe, expect, it } from "vitest";
import {
  buildScenario,
  codeFromSearch,
  defaultCode,
  defaultOptions,
  noCredential,
  STARTING_FILES,
  validateOptions,
  type Credential,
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
      value: {
        auth: { kind: "gateway", port: 18081 },
        model: "m",
        effort: "medium",
        minutes: 15,
      },
    });
  });

  it.each<Credential["kind"]>(["apiKey", "oauthToken"])(
    "needs no gateway port for a real %s, only a non-empty value",
    (kind) => {
      expect(validateOptions(options({ gateway: "abc" }), { kind, value: " s " })).toMatchObject({
        ok: true,
        value: { auth: { kind, secret: "s" } },
      });
      expect(validateOptions(options({}), { kind, value: "  " })).toEqual({
        ok: false,
        message: "enter the key or token, or choose the gateway",
      });
    },
  );
});

describe("buildScenario", () => {
  const input = {
    prompt: "hi",
    options: {
      auth: { kind: "gateway", port: 18081 } as const,
      model: "m",
      effort: "high",
      minutes: 2,
    },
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

  const CANARY = "e2e-credential-canary";
  const real = (kind: "apiKey" | "oauthToken") => ({
    ...input,
    options: { ...input.options, auth: { kind, secret: CANARY } },
  });

  it("an api key reaches the run as ANTHROPIC_API_KEY, through the page's own relay", () => {
    const { env } = buildScenario(real("apiKey"));

    expect(env["ANTHROPIC_API_KEY"]).toBe(CANARY);
    expect(env["CLAUDE_CODE_OAUTH_TOKEN"]).toBeUndefined();
    expect(env["ANTHROPIC_BASE_URL"]).toBe("http://127.0.0.1:5173/anthropic");
  });

  it("an oauth token reaches the run as CLAUDE_CODE_OAUTH_TOKEN and no api key is set", () => {
    const { env } = buildScenario(real("oauthToken"));

    expect(env["CLAUDE_CODE_OAUTH_TOKEN"]).toBe(CANARY);
    expect(env["ANTHROPIC_API_KEY"]).toBeUndefined();
    expect(env["ANTHROPIC_BASE_URL"]).toBe("http://127.0.0.1:5173/anthropic");
  });

  it("no credential is in the run scenario files or arguments", () => {
    for (const kind of ["apiKey", "oauthToken"] as const) {
      const scenario = buildScenario(real(kind));
      const { env, ...rest } = scenario;

      expect(JSON.stringify(rest)).not.toContain(CANARY);
      expect(Object.values(env).filter((value) => value === CANARY)).toHaveLength(1);
    }
  });

  it("the default credential is the gateway", () => {
    expect(noCredential).toEqual({ kind: "gateway", value: "" });
  });
});

describe("codeFromSearch", () => {
  it("is the default choice for an address with no choice in it", () => {
    expect(codeFromSearch("")).toEqual(defaultCode);
    expect(codeFromSearch("?session=work")).toEqual(defaultCode);
  });

  it("takes the version, registry and platform an address names", () => {
    expect(
      codeFromSearch("?version=2.1.9&registry=http%3A%2F%2F127.0.0.1%3A4873&platform=linux-arm64"),
    ).toEqual({ version: "2.1.9", registry: "http://127.0.0.1:4873", platform: "linux-arm64" });
  });

  it("keeps the default for an empty value or a platform that is not offered", () => {
    expect(codeFromSearch("?version=&registry=&platform=amiga")).toEqual(defaultCode);
  });
});
