import { describe, expect, it } from "vitest";
import {
  buildScenario,
  codeFromSearch,
  defaultCode,
  defaultOptions,
  noCredential,
  normalizeRelayUrl,
  STARTING_FILES,
  validateOptions,
  type Credential,
  type Options,
  type ScenarioInput,
} from "./scenario.ts";
import { CLI_EXECUTABLE } from "./protocol.ts";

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

  it.each(["x", "0", "-1", "Infinity"])("rejects the time limit %j", (limit) => {
    expect(validateOptions(options({ limit }))).toEqual({
      ok: false,
      message: "the time limit is a number of minutes above 0, or empty for no limit",
    });
  });

  it("trims the model and defaults an empty effort to medium", () => {
    expect(validateOptions(options({ model: " m ", effort: " " }))).toEqual({
      ok: true,
      value: {
        auth: { kind: "gateway", port: 18081 },
        model: "m",
        effort: "medium",
        minutes: 15,
        flags: [],
        env: {},
      },
    });
  });

  it("splits extra flags into words, holding a quoted word whole", () => {
    expect(
      validateOptions(options({ flags: "--max-turns 3 --append-system-prompt 'be brief'" })),
    ).toMatchObject({
      ok: true,
      value: { flags: ["--max-turns", "3", "--append-system-prompt", "be brief"] },
    });
  });

  it.each(["-p", "--print", "--output-format=json", "--resume", "-r", "--verbose"])(
    "refuses the flag %s that the page owns",
    (flag) => {
      expect(validateOptions(options({ flags: `--max-turns 3 ${flag}` }))).toMatchObject({
        ok: false,
        message: expect.stringContaining("is set by the page") as string,
      });
    },
  );

  it.each(["-p", "--print", "--output-format=json", "--resume", "-r", "--verbose"])(
    "takes the flag %s in exact mode, where the page owns none",
    (flag) => {
      expect(
        validateOptions(options({ flags: `--max-turns 3 ${flag}` }), { exact: true }),
      ).toMatchObject({ ok: true, value: { flags: ["--max-turns", "3", flag] } });
    },
  );

  it("refuses a quote that is never closed", () => {
    expect(validateOptions(options({ flags: "--append-system-prompt 'x" }))).toEqual({
      ok: false,
      message: "the extra flags have a quote that is never closed",
    });
  });

  it("reads extra variables from NAME=value lines, keeping an equals sign in the value", () => {
    expect(validateOptions(options({ env: "A=1\n\nB=x=y\nC=" }))).toMatchObject({
      ok: true,
      value: { env: { A: "1", B: "x=y", C: "" } },
    });
  });

  it.each(["1A=x", "A-B=x", "NOVALUE"])("refuses the variable line %j", (env) => {
    expect(validateOptions(options({ env })).ok).toBe(false);
  });

  it.each([
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
  ])("refuses %s, which the credential control owns", (name) => {
    expect(validateOptions(options({ env: `${name}=x` }))).toMatchObject({
      ok: false,
      message: expect.stringContaining("credential control") as string,
    });
  });

  it.each([
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
  ])("takes %s typed by the person under Claude Code's own sign-in, which sets none", (name) => {
    expect(
      validateOptions(options({ gateway: "abc", env: `${name}=x` }), {
        credential: { kind: "signIn", value: "" },
      }),
    ).toMatchObject({ ok: true, value: { auth: { kind: "signIn" }, env: { [name]: "x" } } });
  });

  it.each<Credential["kind"]>(["apiKey", "oauthToken", "authToken"])(
    "needs no gateway port for a real %s, only a non-empty value",
    (kind) => {
      expect(
        validateOptions(options({ gateway: "abc" }), { credential: { kind, value: " s " } }),
      ).toMatchObject({
        ok: true,
        value: { auth: { kind, secret: "s" } },
      });
      expect(validateOptions(options({}), { credential: { kind, value: "  " } })).toEqual({
        ok: false,
        message: "enter the key or token, or choose the gateway",
      });
    },
  );

  it("normalises optional custom relay URLs and enables the gateway when static hosting uses one", () => {
    expect(normalizeRelayUrl("")).toBeNull();
    expect(normalizeRelayUrl("   ")).toBeNull();
    expect(normalizeRelayUrl("not a url")).toBeNull();
    expect(normalizeRelayUrl("ftp://example.com")).toBeNull();
    expect(normalizeRelayUrl("ws://127.0.0.1:4173")).toBeNull();
    expect(normalizeRelayUrl("  http://127.0.0.1:4173///  ")).toBe("http://127.0.0.1:4173");
    expect(normalizeRelayUrl("https://relay.example.com/prefix/")).toBe(
      "https://relay.example.com/prefix",
    );

    expect(
      validateOptions(options({ relayUrl: "ftp://127.0.0.1:4173" }), { hasRelay: false }),
    ).toEqual({
      ok: false,
      message: "the relay address must be a valid http or https URL",
    });

    const checked = validateOptions(options({ relayUrl: "  http://127.0.0.1:4173/  " }), {
      hasRelay: false,
    });
    expect(checked).toEqual({
      ok: true,
      value: {
        auth: { kind: "gateway", port: 18081 },
        model: defaultOptions.model,
        effort: "medium",
        minutes: 15,
        relayUrl: "http://127.0.0.1:4173",
        flags: [],
        env: {},
      },
    });
  });
});

describe("buildScenario", () => {
  const input = {
    prompt: "hi",
    options: {
      auth: { kind: "gateway", port: 18081 } as const,
      model: "m",
      effort: "high",
      minutes: 2,
      flags: [] as readonly string[],
      env: {} as Readonly<Record<string, string>>,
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

  it.each(["", "  "])("gives a run no time limit when the field holds %j", (limit) => {
    const checked = validateOptions(options({ limit }));
    if (!checked.ok) throw new Error(checked.message);

    expect(checked.value).not.toHaveProperty("minutes");
    expect(buildScenario({ ...input, options: checked.value })).not.toHaveProperty("timeoutMs");
  });

  it("starts the CLI interactive in a terminal, without -p, resuming the conversation", () => {
    const terminal = { cols: 90, rows: 20 };
    const scenario = buildScenario({ ...input, sessionId: "abc", terminal });

    expect(scenario.args.slice(0, 2)).toEqual(["hi", "--model"]);
    expect(scenario.args).not.toContain("-p");
    expect(scenario.args.slice(-2)).toEqual(["--resume", "abc"]);
    expect(scenario.tty).toEqual(terminal);
    expect(scenario.env["TERM"]).toBe("xterm-256color");
  });

  it("hosts a run as an SDK host: open input carrying the prompt, stream-json both ways and permission requests on stdio", () => {
    const scenario = buildScenario({ ...input, sdkHost: true });

    expect(scenario.args.slice(0, 9)).toEqual([
      "-p",
      "--input-format",
      "stream-json",
      "--permission-prompt-tool",
      "stdio",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
    ]);
    expect(scenario.args).not.toContain("hi");
    expect(scenario.stdin).toBe("open");
    expect(buildScenario(input).stdin).toBeUndefined();
  });

  it("hosts an exact-mode run on the typed flags alone, with the prompt kept out of them", () => {
    const scenario = buildScenario({
      ...input,
      exact: true,
      sdkHost: true,
      options: { ...input.options, flags: ["-p", "--input-format", "stream-json"] },
    });

    expect(scenario.args).toEqual(["-p", "--input-format", "stream-json"]);
    expect(scenario.stdin).toBe("open");
  });

  it("never hosts a run with a terminal", () => {
    const scenario = buildScenario({ ...input, sdkHost: true, terminal: { cols: 80, rows: 24 } });

    expect(scenario.stdin).toBeUndefined();
    expect(scenario.args[0]).toBe("hi");
  });

  it("gives an interactive run with no first message none", () => {
    const scenario = buildScenario({ ...input, prompt: "", terminal: { cols: 80, rows: 24 } });

    expect(scenario.args[0]).toBe("--model");
  });

  it("sends every run's requests for other origins through the page server's host relay, printed or interactive", () => {
    const interactive = buildScenario({ ...input, terminal: { cols: 80, rows: 24 } });

    expect(interactive.relay).toBe("http://127.0.0.1:5173/relay");
    expect(buildScenario(input).relay).toBe("http://127.0.0.1:5173/relay");
  });

  it("leaves the page's model out when the model field is empty, so a typed ANTHROPIC_MODEL stands", () => {
    const scenario = buildScenario({
      ...input,
      options: { ...input.options, model: "", env: { ANTHROPIC_MODEL: "typed" } },
    });

    expect(scenario.args).not.toContain("--model");
    expect(scenario.env["ANTHROPIC_MODEL"]).toBe("typed");
    expect(scenario.env["ANTHROPIC_SMALL_FAST_MODEL"]).toBeUndefined();
  });

  const exact = (change: Partial<ScenarioInput> = {}) =>
    buildScenario({
      ...input,
      sessionId: "abc",
      exact: true,
      ...change,
      options: {
        ...input.options,
        flags: ["-p", "--output-format", "json"],
        env: { DISABLE_TELEMETRY: "0" },
      },
    });

  it("passes in exact mode only the prompt and the typed flags, and never resumes", () => {
    expect(exact().args).toEqual(["hi", "-p", "--output-format", "json"]);
    expect(exact({ prompt: "" }).args).toEqual(["-p", "--output-format", "json"]);
  });

  it("sets in exact mode only the shim environment, the typed variables and the credential", () => {
    const { env } = exact();

    expect(env["DISABLE_TELEMETRY"]).toBe("0");
    for (const name of [
      "ANTHROPIC_MODEL",
      "ANTHROPIC_SMALL_FAST_MODEL",
      "CLAUDE_CODE_EFFORT_LEVEL",
      "DISABLE_AUTOUPDATER",
      "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
    ]) {
      expect(env[name]).toBeUndefined();
    }
    expect(env["HOME"]).toBe("/home/user");
    expect(env["ANTHROPIC_BASE_URL"]).toBe("http://127.0.0.1:5173/gw/18081");
  });

  it("starts an exact-mode terminal run with the typed arguments in a terminal", () => {
    const scenario = exact({ terminal: { cols: 80, rows: 24 } });

    expect(scenario.args).toEqual(["hi", "-p", "--output-format", "json"]);
    expect(scenario.tty).toEqual({ cols: 80, rows: 24 });
  });

  it("resumes the conversation by its session id", () => {
    expect(buildScenario({ ...input, sessionId: "abc" }).args.slice(-2)).toEqual([
      "--resume",
      "abc",
    ]);
  });

  const extra = ({
    flags = [],
    env = {},
    sessionId = null,
  }: Readonly<{
    flags?: readonly string[];
    env?: Readonly<Record<string, string>>;
    sessionId?: string | null;
  }>) => buildScenario({ ...input, sessionId, options: { ...input.options, flags, env } });

  it("appends extra flags after the page's own, so a later flag wins", () => {
    const { args } = extra({ flags: ["--max-turns", "3", "--model", "other"] });

    expect(args.slice(-4)).toEqual(["--max-turns", "3", "--model", "other"]);
  });

  it("an extra variable reaches the run and replaces the page's default, never the credential's", () => {
    const { env } = extra({
      env: {
        DISABLE_TELEMETRY: "0",
        CLAUDE_CODE_MAX_OUTPUT_TOKENS: "123",
        ANTHROPIC_BASE_URL: "http://elsewhere",
      },
    });

    expect(env["DISABLE_TELEMETRY"]).toBe("0");
    expect(env["CLAUDE_CODE_MAX_OUTPUT_TOKENS"]).toBe("123");
    expect(env["ANTHROPIC_BASE_URL"]).toBe("http://127.0.0.1:5173/gw/18081");
  });

  it.each(["--continue", "-c", "--continue=1"])(
    "does not also resume by id when the extra flags say %s",
    (flag) => {
      expect(extra({ flags: [flag], sessionId: "abc" }).args).not.toContain("--resume");
    },
  );

  it("starts with the shim programs, the CLI's own executable and the kept files, which win over the programs", () => {
    const { files } = buildScenario({ ...input, files: { "/work/a.txt": "x", "/bin/sh": "mine" } });

    expect(files["/usr/bin/cat"]).toBe("#!shim\n");
    expect(files[CLI_EXECUTABLE]).toBe("#!shim\n");
    expect(files["/work/a.txt"]).toBe("x");
    expect(files["/bin/sh"]).toBe("mine");
  });

  const CANARY = "e2e-credential-canary";
  const real = (kind: "apiKey" | "oauthToken" | "authToken") => ({
    ...input,
    options: { ...input.options, auth: { kind, secret: CANARY } },
  });

  const RELAY = "http://127.0.0.1:5173/relay";

  it("an api key reaches the run as ANTHROPIC_API_KEY, with no base URL and the Anthropic API relayed through the page's own server", () => {
    const { env, relay } = buildScenario(real("apiKey"));

    expect(env["ANTHROPIC_API_KEY"]).toBe(CANARY);
    expect(env["CLAUDE_CODE_OAUTH_TOKEN"]).toBeUndefined();
    expect(env["ANTHROPIC_BASE_URL"]).toBeUndefined();
    expect(relay).toBe(RELAY);
  });

  it("an oauth token reaches the run as CLAUDE_CODE_OAUTH_TOKEN and no api key is set, by the same route", () => {
    const { env, relay } = buildScenario(real("oauthToken"));

    expect(env["CLAUDE_CODE_OAUTH_TOKEN"]).toBe(CANARY);
    expect(env["ANTHROPIC_API_KEY"]).toBeUndefined();
    expect(env["ANTHROPIC_BASE_URL"]).toBeUndefined();
    expect(relay).toBe(RELAY);
  });

  it("a bearer token reaches the run as ANTHROPIC_AUTH_TOKEN alone, by the same route", () => {
    const { env, relay } = buildScenario(real("authToken"));

    expect(env["ANTHROPIC_AUTH_TOKEN"]).toBe(CANARY);
    expect(env["ANTHROPIC_API_KEY"]).toBeUndefined();
    expect(env["CLAUDE_CODE_OAUTH_TOKEN"]).toBeUndefined();
    expect(env["ANTHROPIC_BASE_URL"]).toBeUndefined();
    expect(relay).toBe(RELAY);
  });

  it("Claude Code's own sign-in sets no credential and no base URL, and passes the ones the person typed", () => {
    const own = buildScenario({
      ...input,
      options: {
        ...input.options,
        auth: { kind: "signIn" },
        env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:4000" },
      },
    });

    expect(own.env["ANTHROPIC_BASE_URL"]).toBe("http://127.0.0.1:4000");
    for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]) {
      expect(own.env[name]).toBeUndefined();
    }
    expect(own.relay).toBe(RELAY);
  });

  it("no credential is in the run scenario files or arguments", () => {
    for (const kind of ["apiKey", "oauthToken", "authToken"] as const) {
      const scenario = buildScenario(real(kind));
      const { env, ...rest } = scenario;

      expect(JSON.stringify(rest)).not.toContain(CANARY);
      expect(Object.values(env).filter((value) => value === CANARY)).toHaveLength(1);
    }
  });

  it("the default credential is the gateway", () => {
    expect(noCredential).toEqual({ kind: "gateway", value: "" });
  });

  it("omits relay and loopback when hasRelay is false, and refuses the loopback gateway", () => {
    expect(validateOptions(options({}), { hasRelay: false })).toEqual({
      ok: false,
      message:
        "the loopback gateway needs the local page server; enter an API key or choose signIn",
    });
    expect(
      validateOptions(options({ gateway: "abc" }), {
        credential: { kind: "apiKey", value: CANARY },
        hasRelay: false,
      }).ok,
    ).toBe(true);

    const direct = buildScenario({ ...real("apiKey"), hasRelay: false });
    expect(direct.relay).toBeUndefined();
    expect(direct.loopback).toBeUndefined();
    expect(direct.env["ANTHROPIC_API_KEY"]).toBe(CANARY);
  });

  it("sets BROWSER and seeds the browser opener for interactive relayed runs unless exact mode omits it", () => {
    const interactive = buildScenario({
      ...input,
      terminal: { cols: 80, rows: 24 },
      hasRelay: true,
    });
    expect(interactive.env["BROWSER"]).toBe("/usr/bin/browser-open");
    expect(interactive.files["/usr/bin/browser-open"]).toBe("#!shim\n");

    const customBrowser = buildScenario({
      ...input,
      options: { ...input.options, env: { BROWSER: "/custom/open" } },
      terminal: { cols: 80, rows: 24 },
      hasRelay: true,
    });
    expect(customBrowser.env["BROWSER"]).toBe("/custom/open");

    const withoutRelay = buildScenario({
      ...input,
      terminal: { cols: 80, rows: 24 },
      hasRelay: false,
    });
    expect(withoutRelay.env["BROWSER"]).toBeUndefined();

    const exactInteractive = exact({ terminal: { cols: 80, rows: 24 }, hasRelay: true });
    expect(exactInteractive.env["BROWSER"]).toBeUndefined();
  });

  it("uses a custom relay URL for relay, loopback, gateway URL, and interactive browser opener even when hasRelay is false", () => {
    const scenario = buildScenario({
      ...input,
      origin: "https://mearman.github.io",
      hasRelay: false,
      terminal: { cols: 80, rows: 24 },
      options: { ...input.options, relayUrl: "https://relay.example.com" },
    });

    expect(scenario.relay).toBe("https://relay.example.com/relay");
    expect(scenario.loopback).toBe("wss://relay.example.com/loopback");
    expect(scenario.env["ANTHROPIC_BASE_URL"]).toBe("https://relay.example.com/gw/18081");
    expect(scenario.env["BROWSER"]).toBe("/usr/bin/browser-open");
    expect(scenario.files["/usr/bin/browser-open"]).toBe("#!shim\n");
  });

  it("includes relay without loopback and refuses gateway when hasRelay is true and hasGateway is false", () => {
    expect(validateOptions(options({}), { hasRelay: true, hasGateway: false })).toEqual({
      ok: false,
      message:
        "the loopback gateway needs the local page server; enter an API key or choose signIn",
    });

    const hosted = buildScenario({
      ...real("oauthToken"),
      origin: "https://isomorphic-claude.pages.dev",
      hasRelay: true,
      hasGateway: false,
    });
    expect(hosted.relay).toBe("https://isomorphic-claude.pages.dev/relay");
    expect(hosted.loopback).toBeUndefined();
    expect(hosted.env["CLAUDE_CODE_OAUTH_TOKEN"]).toBe(CANARY);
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
