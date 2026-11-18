import {
  DEFAULT_PLATFORM,
  DEFAULT_REGISTRY,
  DEFAULT_VERSION_TAG,
  PLATFORMS,
} from "../latest/registry.ts";
import type { PlatformOption } from "../latest/registry.ts";
import { SMOKE_TIMEOUT_MS } from "../latest/smoke.ts";
import type { Files, Scenario } from "./protocol.ts";

/** The settings a person edits next to the prompt, kept as typed text until a message is sent. */
export interface Options {
  readonly gateway: string;
  readonly model: string;
  readonly effort: string;
  readonly limit: string;
}

/** What the version control holds: which Claude Code version to run (a published version or a dist-tag such as `latest`), which registry to read it from and which platform package to take its code from. */
export interface CodeChoice {
  readonly version: string;
  readonly registry: string;
  readonly platform: PlatformOption;
}

/** What a run authenticates with: the loopback gateway, which needs nothing, an Anthropic API key, or the token `claude setup-token` mints for a Claude subscription. */
export type CredentialKind = "gateway" | "apiKey" | "oauthToken";

/** The credential as typed: its kind and the secret. It is held in page memory only and is never part of a saved session. */
export interface Credential {
  readonly kind: CredentialKind;
  readonly value: string;
}

/** The credential of a page nobody has set one on: the gateway, with no secret. */
export const noCredential: Credential = { kind: "gateway", value: "" };

/** How a validated run reaches a model: a gateway port on this machine, or the Anthropic API with a key or a subscription token. */
export type Auth =
  | { readonly kind: "gateway"; readonly port: number }
  | { readonly kind: "apiKey" | "oauthToken"; readonly secret: string };

/** Options that have passed validation. */
export interface RunOptions {
  readonly auth: Auth;
  readonly model: string;
  readonly effort: string;
  readonly minutes: number;
}

/** The outcome of checking the options: the values to run with, or the sentence to show. */
export type Validation =
  | { readonly ok: true; readonly value: RunOptions }
  | { readonly ok: false; readonly message: string };

/** The lowest port a person may name. */
export const MIN_PORT = 1024;
/** The highest port there is. */
export const MAX_PORT = 65535;
/** The time limit, in minutes, when the field holds no usable number. */
export const DEFAULT_MINUTES = 15;
/** The effort level when the field is empty. */
export const DEFAULT_EFFORT = "medium";
const MS_PER_MINUTE = 60_000;

/** What the options hold before anyone edits them. */
export const defaultOptions: Options = {
  gateway: "18081",
  model: "qwen3.8-27b",
  effort: DEFAULT_EFFORT,
  limit: String(DEFAULT_MINUTES),
};

/** The newest published release until a person picks another. The platform package is only read for its JavaScript, so it need not match the machine: the process the page presents is a Linux one (`HOME` is `/home/user`, `PATH` is `/usr/bin`), so the platform is the one the registry module defaults to for that, never read from the browser. */
export const defaultCode: CodeChoice = {
  version: DEFAULT_VERSION_TAG,
  registry: DEFAULT_REGISTRY,
  platform: DEFAULT_PLATFORM,
};

/**
 * The version choice an address names, so a link can open the page on a given Claude Code: `?version=2.1.9&registry=<url>&platform=<package>`.
 * @param search - The address's query string, such as `window.location.search`.
 * @returns The default choice with each part the address gives: a non-empty `version` and `registry`, and a `platform` that is one of the offered packages.
 */
export function codeFromSearch(search: string): CodeChoice {
  const params = new URLSearchParams(search);
  const version = params.get("version");
  const registry = params.get("registry");
  const platform = PLATFORMS.find((offered) => offered === params.get("platform"));

  return {
    version: version === null || version === "" ? defaultCode.version : version,
    registry: registry === null || registry === "" ? defaultCode.registry : registry,
    platform: platform ?? defaultCode.platform,
  };
}

/** The files a conversation starts with. */
export const STARTING_FILES: Files = { "/work/a.txt": "alpha line\nsecond line\n" };

/** The programs the CLI expects to find; each is a marker the shim recognises, not an executable. */
const SHIM_PROGRAMS = [
  "bash",
  "sh",
  "zsh",
  "env",
  "cat",
  "ls",
  "grep",
  "rg",
  "git",
  "ps",
  "tmux",
  "head",
  "tail",
  "wc",
  "mkdir",
  "rm",
  "touch",
  "pwd",
  "echo",
  "sleep",
  "true",
  "false",
];

const SHIM_MARKER = "#!shim\n";

/** How a run authenticates, from the typed options and credential: a real key or token needs a value and no port, the gateway needs a whole port from 1024 to 65535. */
function authOf(options: Options, credential: Credential): Auth | string {
  if (credential.kind !== "gateway") {
    const secret = credential.value.trim();

    return secret === ""
      ? "enter the key or token, or choose the gateway"
      : { kind: credential.kind, secret };
  }
  const port = Number(options.gateway);
  if (!Number.isInteger(port) || port < MIN_PORT || port > MAX_PORT) {
    return `the gateway port is a number from ${String(MIN_PORT)} to ${String(MAX_PORT)}`;
  }

  return { kind: "gateway", port };
}

/** Checks the typed options and credential: a gateway run needs a port from 1024 to 65535, a key or token run needs the value, an empty effort means medium, an unusable limit means fifteen minutes. */
export function validateOptions(
  options: Options,
  credential: Credential = noCredential,
): Validation {
  const auth = authOf(options, credential);
  if (typeof auth === "string") return { ok: false, message: auth };
  const minutes = Number(options.limit);

  return {
    ok: true,
    value: {
      auth,
      model: options.model.trim(),
      effort: options.effort.trim() || DEFAULT_EFFORT,
      minutes: minutes || DEFAULT_MINUTES,
    },
  };
}

/** What a scenario is built from. */
export interface ScenarioInput {
  readonly prompt: string;
  readonly options: RunOptions;
  /** The files as the last update left them. */
  readonly files: Files;
  /** The conversation to resume, or none for a new one. */
  readonly sessionId: string | null;
  /** The page's own origin, which proxies the gateway at `/gw/<port>` and the Anthropic API at `/anthropic`. */
  readonly origin: string;
}

/** The files the CLI starts with: the shim programs it expects to find, and `files` on top. */
function seedFiles(files: Readonly<Files>): Files {
  return {
    ...Object.fromEntries(SHIM_PROGRAMS.map((name) => [`/usr/bin/${name}`, SHIM_MARKER])),
    "/bin/bash": SHIM_MARKER,
    "/bin/sh": SHIM_MARKER,
    ...files,
  };
}

/** The environment of a process with no gateway: the home, path, shell and terminal the shim presents. */
const BASE_ENV: Readonly<Record<string, string>> = {
  HOME: "/home/user",
  PATH: "/usr/local/bin:/usr/bin:/bin",
  SHELL: "/bin/bash",
  USER: "user",
  TERM: "dumb",
  LANG: "C.UTF-8",
};

/** What a smoke test of a candidate bundle is given. */
export interface SmokeScenarioInput {
  /** The arguments after the program name, such as `--version`. */
  readonly args: readonly string[];
  /** Where the frame imports the candidate from. */
  readonly bundleUrl: string;
  /** The candidate's embedded text assets. */
  readonly assets: Readonly<Record<string, string>>;
}

/** The scenario that boots a candidate bundle once with `args`, in the same shim environment as a message, with the time the smoke test allows. */
export function buildSmokeScenario({ args, bundleUrl, assets }: SmokeScenarioInput): Scenario {
  return {
    args: [...args],
    env: { ...BASE_ENV, DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1" },
    files: seedFiles(STARTING_FILES),
    cwd: "/work",
    timeoutMs: SMOKE_TIMEOUT_MS,
    bundleUrl,
    assets: { ...assets },
  };
}

/** The path under the page's origin that the server relays to the Anthropic API. */
export const ANTHROPIC_PREFIX = "/anthropic";

/** The environment that points the CLI at its model: the gateway relay with a throwaway key, or the API relay with the person's own key or token (the only place the secret goes). */
function authEnv(auth: Auth, origin: string): Record<string, string> {
  if (auth.kind === "gateway") {
    return {
      ANTHROPIC_BASE_URL: `${origin}/gw/${String(auth.port)}`,
      ANTHROPIC_API_KEY: "sk-throwaway-loopback-gateway",
    };
  }
  const base = { ANTHROPIC_BASE_URL: `${origin}${ANTHROPIC_PREFIX}` };

  return auth.kind === "apiKey"
    ? { ...base, ANTHROPIC_API_KEY: auth.secret }
    : { ...base, CLAUDE_CODE_OAUTH_TOKEN: auth.secret };
}

/** A scenario before the page has said which bundle runs it: the page adds the bundle's URL and assets when it hosts the frame. */
export type RunScenario = Omit<Scenario, "bundleUrl" | "assets">;

/** The scenario for one message: the CLI arguments and environment of the earlier plain page, resuming `sessionId` when there is one. */
export function buildScenario({
  prompt,
  options,
  files,
  sessionId,
  origin,
}: ScenarioInput): RunScenario {
  return {
    args: [
      "-p",
      prompt,
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--model",
      options.model,
      "--allowedTools",
      "Read Edit Write Grep Glob Bash",
      "--permission-mode",
      "acceptEdits",
      ...(sessionId === null ? [] : ["--resume", sessionId]),
    ],
    env: {
      ...BASE_ENV,
      ...authEnv(options.auth, origin),
      ANTHROPIC_MODEL: options.model,
      ANTHROPIC_SMALL_FAST_MODEL: options.model,
      CLAUDE_CODE_EFFORT_LEVEL: options.effort,
      DISABLE_AUTOUPDATER: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_TELEMETRY: "1",
    },
    files: seedFiles(files),
    cwd: "/work",
    timeoutMs: options.minutes * MS_PER_MINUTE,
  };
}
