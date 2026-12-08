import { DEFAULT_PLATFORM, DEFAULT_REGISTRY, PLATFORMS } from "../latest/registry.ts";
import type { PlatformOption } from "../latest/registry.ts";
import { CLAUDE_VERSIONS } from "../latest/versions.ts";
import { SMOKE_TIMEOUT_MS } from "../latest/smoke.ts";
import { CLI_EXECUTABLE, type Files, type Scenario, type TerminalSize } from "./protocol.ts";
import { BROWSER_OPENER } from "node-shims/shims/child_process/start.ts";
import { SHIM_MARKER } from "provider-memory/shim-program.ts";
import { bridgeBase } from "./loopback-bridge.ts";
import { RELAY_PREFIX } from "./relay.ts";

/** The settings a person edits next to the prompt, kept as typed text until a message is sent. */
export interface Options {
  readonly gateway: string;
  readonly model: string;
  readonly effort: string;
  readonly limit: string;
  /** Extra CLI flags, as typed: words separated by spaces, with single or double quotes around a word that holds spaces. */
  readonly flags: string;
  /** Extra environment variables, as typed: one `NAME=value` per line. */
  readonly env: string;
  /** Optional custom relay server URL, as typed; empty uses the page's own origin when it hosts a relay. */
  readonly relayUrl?: string;
}

/** What the version control holds: which Claude Code version to run (a published version or a dist-tag such as `latest`), which registry to read it from and which platform package to take its code from. */
export interface CodeChoice {
  readonly version: string;
  readonly registry: string;
  readonly platform: PlatformOption;
}

/**
 * What a run authenticates with: the loopback gateway, which needs nothing; an Anthropic API key (`ANTHROPIC_API_KEY`); the token `claude setup-token` mints for a Claude subscription (`CLAUDE_CODE_OAUTH_TOKEN`); a bearer token (`ANTHROPIC_AUTH_TOKEN`); or Claude Code's own sign-in (`signIn`), where the page sets no credential at all and the CLI signs in as it does outside the page: with the claude.ai login `claude auth login` made in this page (see `HELD_PATHS`), an `apiKeyHelper` in its settings, or the credential variables the person types.
 */
export type CredentialKind = "gateway" | "apiKey" | "oauthToken" | "authToken" | "signIn";

/** The kinds whose secret the person types into the credential control. */
export const SECRET_KINDS = ["apiKey", "oauthToken", "authToken"] as const;

/** A kind whose secret the person types. */
export type SecretKind = (typeof SECRET_KINDS)[number];

/** Whether a kind takes a secret typed into the credential control. */
export function isSecretKind(kind: CredentialKind): kind is SecretKind {
  return SECRET_KINDS.some((secret) => secret === kind);
}

/** The credential as typed: its kind and the secret. It is held in page memory only and is never part of a saved session. */
export interface Credential {
  readonly kind: CredentialKind;
  readonly value: string;
}

/** The credential of a page nobody has set one on: the gateway, with no secret. */
export const noCredential: Credential = { kind: "gateway", value: "" };

/** How a validated run reaches a model: a gateway port on this machine, the Anthropic API with a typed secret, or Claude Code's own sign-in, which the page gives nothing for. */
export type Auth =
  | { readonly kind: "gateway"; readonly port: number }
  | { readonly kind: SecretKind; readonly secret: string }
  | { readonly kind: "signIn" };

/** Options that have passed validation. */
export interface RunOptions {
  readonly auth: Auth;
  readonly model: string;
  readonly effort: string;
  /** The time limit of the run in minutes; absent means the run has none. */
  readonly minutes?: number;
  /** Normalised custom relay server URL when configured; absent means use the page's own origin when it has a relay. */
  readonly relayUrl?: string;
  /** The extra flags, split into words. */
  readonly flags: readonly string[];
  /** The extra environment variables. */
  readonly env: Readonly<Record<string, string>>;
}

/** The outcome of checking the options: the values to run with, or the sentence to show. */
export type Validation =
  | { readonly ok: true; readonly value: RunOptions }
  | { readonly ok: false; readonly message: string };

/** The lowest port a person may name. */
export const MIN_PORT = 1024;
/** The highest port there is. */
export const MAX_PORT = 65535;
/** The time limit, in minutes, the page starts with. */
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
  flags: "",
  env: "",
  relayUrl: "",
};

/** The flags the page owns in its default mode: the run is non-interactive with streamed JSON output, which the page parses, its input is the prompt or, when the page hosts the run as an SDK host, stream-json lines the page writes, and the page resumes the conversation itself. In exact mode the person may type any of them. */
export const RESERVED_FLAGS: ReadonlySet<string> = new Set([
  "-p",
  "--print",
  "--output-format",
  "--input-format",
  "--include-partial-messages",
  "--verbose",
  "-r",
  "--resume",
]);

/** The variables the credential control owns: where the run reaches a model, and what it signs in with. Under Claude Code's own sign-in the control sets none of them, and the person may type them. */
export const RESERVED_ENV: ReadonlySet<string> = new Set([
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
]);

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;

/** Splits typed flags into words: spaces separate, and a single or double quote holds spaces and the other quote. A quote left open is an error. */
function splitWords(text: string): readonly string[] | string {
  const words: string[] = [];
  let word: string | null = null;
  let quote: string | null = null;
  for (const char of text) {
    if (quote !== null) {
      if (char === quote) quote = null;
      else word = (word ?? "") + char;
    } else if (char === '"' || char === "'") {
      quote = char;
      word ??= "";
    } else if (/\s/u.test(char)) {
      if (word !== null) words.push(word);
      word = null;
    } else {
      word = (word ?? "") + char;
    }
  }
  if (quote !== null) return "the extra flags have a quote that is never closed";
  if (word !== null) words.push(word);

  return words;
}

/** The flag a word names: `--model=x` names `--model`. */
function flagName(word: string): string {
  return word.split("=", 1)[0] ?? word;
}

/** The extra flags the page may add: in the default mode, words that do not set a flag the page owns (a value word after a flag is not a flag name); in exact mode, any words. */
function checkFlags(text: string, exact: boolean): readonly string[] | string {
  const words = splitWords(text);
  if (typeof words === "string") return words;
  const owned = exact
    ? undefined
    : words.find((word) => word.startsWith("-") && RESERVED_FLAGS.has(flagName(word)));

  return owned === undefined
    ? words
    : `${flagName(owned)} is set by the page, so it cannot be an extra flag`;
}

/** The extra variables the page may add, from lines of `NAME=value`: empty lines are skipped, and a name the credential control owns is refused unless it sets none (`controlled` false). */
function checkEnv(text: string, controlled: boolean): Record<string, string> | string {
  const env: Record<string, string> = {};
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    const at = line.indexOf("=");
    const name = at === -1 ? line.trim() : line.slice(0, at).trim();
    if (!ENV_NAME.test(name)) return `"${name}" is not an environment variable name`;
    if (at === -1) return `${name} needs a value: write ${name}=value`;
    if (controlled && RESERVED_ENV.has(name)) {
      return `${name} is set by the credential control, so it cannot be an extra variable`;
    }
    env[name] = line.slice(at + 1);
  }

  return env;
}

/** The latest tested and verified release until a person picks another. The platform package is only read for its JavaScript, so it need not match the machine: the process the page presents is a Linux one (`HOME` is `/home/user`, `PATH` is `/usr/bin`), so the platform is the one the registry module defaults to for that, never read from the browser. */
export const defaultCode: CodeChoice = {
  version: CLAUDE_VERSIONS.latestTested,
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

/** The programs the CLI expects to find; each file holds the shim marker, which runs the built-in program of its name, not an executable. */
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

/** How a run authenticates, from the typed options and credential: a key or token needs a value and no port, Claude Code's own sign-in needs neither, the gateway needs a local page server and a whole port from 1024 to 65535. */
function authOf(options: Options, credential: Credential, hasRelay: boolean): Auth | string {
  if (credential.kind === "signIn") return { kind: "signIn" };
  if (isSecretKind(credential.kind)) {
    const secret = credential.value.trim();

    return secret === ""
      ? "enter the key or token, or choose the gateway"
      : { kind: credential.kind, secret };
  }
  if (!hasRelay) {
    return "the loopback gateway needs the local page server; enter an API key or choose signIn";
  }
  const port = Number(options.gateway);
  if (!Number.isInteger(port) || port < MIN_PORT || port > MAX_PORT) {
    return `the gateway port is a number from ${String(MIN_PORT)} to ${String(MAX_PORT)}`;
  }

  return { kind: "gateway", port };
}

/** What the options are checked with besides the typed fields: the credential (the gateway when not given), whether the run is in exact mode, whether the page's origin hosts `/relay` (true by default), and whether it also hosts loopback `/gw` gateways (defaults to `hasRelay`). */
export interface ValidationContext {
  readonly credential?: Credential;
  readonly exact?: boolean;
  readonly hasRelay?: boolean;
  readonly hasGateway?: boolean;
}

/** The time limit the field holds: none when it is empty, else a number of minutes above zero. */
function checkLimit(text: string): { readonly minutes?: number } | string {
  if (text.trim() === "") return {};
  const minutes = Number(text);

  return Number.isFinite(minutes) && minutes > 0
    ? { minutes }
    : "the time limit is a number of minutes above 0, or empty for no limit";
}

/** Normalises an optional custom relay server URL, returning `null` when empty or not a valid `http:` or `https:` URL with a host. */
export function normalizeRelayUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.host === "") {
    return null;
  }

  return url.toString().replace(/\/+$/u, "");
}

/** Checks the typed options and credential: a gateway run needs a port from 1024 to 65535, a key or token run needs the value, an empty effort means medium, an empty limit means no limit and any other limit must be a number of minutes above zero, and a non-empty relay address must be a valid http or https URL. In exact mode the flags the page owns in its default mode may be typed too. */
export function validateOptions(
  options: Options,
  {
    credential = noCredential,
    exact = false,
    hasRelay = true,
    hasGateway = hasRelay,
  }: ValidationContext = {},
): Validation {
  const rawRelayUrl = (options.relayUrl ?? "").trim();
  const normalizedRelay = rawRelayUrl === "" ? null : normalizeRelayUrl(rawRelayUrl);
  if (rawRelayUrl !== "" && normalizedRelay === null) {
    return { ok: false, message: "the relay address must be a valid http or https URL" };
  }
  const effectiveHasGateway = hasGateway || normalizedRelay !== null;
  const auth = authOf(options, credential, effectiveHasGateway);
  if (typeof auth === "string") return { ok: false, message: auth };
  const flags = checkFlags(options.flags, exact);
  if (typeof flags === "string") return { ok: false, message: flags };
  const env = checkEnv(options.env, auth.kind !== "signIn");
  if (typeof env === "string") return { ok: false, message: env };
  const limit = checkLimit(options.limit);
  if (typeof limit === "string") return { ok: false, message: limit };

  return {
    ok: true,
    value: {
      auth,
      model: options.model.trim(),
      effort: options.effort.trim() || DEFAULT_EFFORT,
      ...limit,
      ...(normalizedRelay === null ? {} : { relayUrl: normalizedRelay }),
      flags,
      env,
    },
  };
}

/** Whether a word asks for the most recent conversation, which the page then does not resume by id as well. */
const CONTINUES = (word: string): boolean => word === "-c" || flagName(word) === "--continue";

/** What a scenario is built from. */
export interface ScenarioInput {
  readonly prompt: string;
  readonly options: RunOptions;
  /** The files as the last update left them. */
  readonly files: Files;
  /** The conversation to resume, or none for a new one. */
  readonly sessionId: string | null;
  /** The terminal to run in. With one the CLI starts interactive, `prompt` is its first message (none when empty); without one it prints the answer to `prompt` and ends. */
  readonly terminal?: TerminalSize;
  /** The page's own origin, which proxies the gateway at `/gw/<port>` and other hosts at `/relay` (see `relay.ts`) when a local page server is running. */
  readonly origin: string;
  /** Whether the page's origin hosts a `/relay` proxy; defaults to true. When false (static hosting such as GitHub Pages), requests go directly from the browser without a relay. */
  readonly hasRelay?: boolean;
  /** Whether the page's origin also hosts `/gw/<port>` and `/loopback/<port>` local bridges; defaults to `hasRelay` (`false` on hosted Anthropic-only relays such as Cloudflare Pages). */
  readonly hasGateway?: boolean;
  /** Exact mode: the prompt (when there is one) and the typed flags are the CLI's whole argument list, and the shim environment, the typed variables and the credential its whole environment, with none of the page's own options, defaults or resumption. */
  readonly exact?: boolean;
  /** The page hosts the run as an Agent SDK host does: standard input stays open, and the prompt and every later message go to it as stream-json lines in place of an argument. In the default mode the page asks for that input (`--input-format stream-json`) and for its permission requests (`--permission-prompt-tool stdio`); in exact mode the typed flags must. Not with a terminal. */
  readonly sdkHost?: boolean;
}

/** The files the CLI starts with: the shim programs it expects to find, its own executable, and `files` on top. */
function seedFiles(files: Readonly<Files>, includeBrowserOpener = false): Files {
  return {
    ...Object.fromEntries(SHIM_PROGRAMS.map((name) => [`/usr/bin/${name}`, SHIM_MARKER])),
    "/bin/bash": SHIM_MARKER,
    "/bin/sh": SHIM_MARKER,
    [CLI_EXECUTABLE]: SHIM_MARKER,
    ...(includeBrowserOpener ? { [BROWSER_OPENER]: SHIM_MARKER } : {}),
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
  /** Optional base64-encoded embedded binary assets. */
  readonly binaryAssets?: Readonly<Record<string, string>>;
}

/** The scenario that boots a candidate bundle once with `args`, in the same shim environment as a message, with the time the smoke test allows. */
export function buildSmokeScenario({
  args,
  bundleUrl,
  assets,
  binaryAssets,
}: SmokeScenarioInput): Scenario {
  return {
    args: [...args],
    env: { ...BASE_ENV, DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1" },
    files: seedFiles(STARTING_FILES),
    cwd: "/work",
    timeoutMs: SMOKE_TIMEOUT_MS,
    bundleUrl,
    assets: { ...assets },
    ...(binaryAssets === undefined ? {} : { binaryAssets: { ...binaryAssets } }),
  };
}

/** The variable each typed secret is passed as. */
const SECRET_VARIABLES: Readonly<Record<SecretKind, string>> = {
  apiKey: "ANTHROPIC_API_KEY",
  oauthToken: "CLAUDE_CODE_OAUTH_TOKEN",
  authToken: "ANTHROPIC_AUTH_TOKEN",
};

/** The environment that points the CLI at its model: the gateway relay with a throwaway key; the person's own key or token with no base URL, so the CLI addresses the Anthropic API itself and the page server's host relay carries each request there (the only place the secret goes); or, for Claude Code's own sign-in, nothing. */
function authEnv(auth: Auth, origin: string): Record<string, string> {
  if (auth.kind === "gateway") {
    return {
      ANTHROPIC_BASE_URL: `${origin}/gw/${String(auth.port)}`,
      ANTHROPIC_API_KEY: "sk-throwaway-loopback-gateway",
    };
  }

  if (auth.kind === "signIn") return {};

  return { [SECRET_VARIABLES[auth.kind]]: auth.secret };
}

/** The variables the page sets in its default mode: the model field's model (none when the field is empty, so the CLI's own choice or a typed `ANTHROPIC_MODEL` stands), the effort, no updates and no telemetry or nonessential traffic. A typed variable replaces any of them; exact mode sets none. */
function pageDefaults(options: RunOptions): Record<string, string> {
  return {
    ...(options.model === ""
      ? {}
      : { ANTHROPIC_MODEL: options.model, ANTHROPIC_SMALL_FAST_MODEL: options.model }),
    CLAUDE_CODE_EFFORT_LEVEL: options.effort,
    DISABLE_AUTOUPDATER: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_TELEMETRY: "1",
  };
}

/** The arguments the page adds after the first message in its default mode: the model (none when the field is empty), the tools it allows without asking, edits accepted, and the conversation to resume. */
function pageArgs(options: RunOptions, sessionId: string | null): readonly string[] {
  return [
    ...(options.model === "" ? [] : ["--model", options.model]),
    "--allowedTools",
    "Read Edit Write Grep Glob Bash",
    "--permission-mode",
    "acceptEdits",
    ...(sessionId === null || options.flags.some(CONTINUES) ? [] : ["--resume", sessionId]),
  ];
}

/** A scenario before the page has said which bundle runs it: the page adds the bundle's URL and assets when it hosts the frame. */
export type RunScenario = Omit<Scenario, "bundleUrl" | "assets" | "binaryAssets">;

/** The scenario for one message: the CLI arguments and environment of the earlier plain page, resuming `sessionId` when there is one; in exact mode, only the prompt and flags the person typed, the shim environment, the typed variables and the credential. */
export function buildScenario({
  prompt,
  options,
  files,
  sessionId,
  origin,
  hasRelay = true,
  hasGateway = hasRelay,
  terminal,
  exact = false,
  sdkHost = false,
}: ScenarioInput): RunScenario {
  const customRelay = options.relayUrl ?? "";
  const effectiveRelayOrigin = customRelay !== "" ? customRelay : origin;
  const effectiveHasRelay = hasRelay || customRelay !== "";
  const effectiveHasGateway = hasGateway || customRelay !== "";
  const hosted = sdkHost && terminal === undefined;
  const enableBrowserOpener = terminal !== undefined && effectiveHasRelay && !exact;
  // A hosted run's messages go to its standard input, never into its arguments.
  const first = prompt === "" || hosted ? [] : [prompt];
  // The first message goes before the options: `--allowedTools` takes every word that follows it.
  const asked =
    exact || terminal !== undefined
      ? first
      : [
          "-p",
          ...(hosted
            ? ["--input-format", "stream-json", "--permission-prompt-tool", "stdio"]
            : [prompt]),
          "--output-format",
          "stream-json",
          "--verbose",
          "--include-partial-messages",
        ];

  return {
    args: [...asked, ...(exact ? [] : pageArgs(options, sessionId)), ...options.flags],
    env: {
      ...BASE_ENV,
      ...(terminal === undefined ? {} : { TERM: "xterm-256color" }),
      ...(exact ? {} : pageDefaults(options)),
      ...(enableBrowserOpener ? { BROWSER: BROWSER_OPENER } : {}),
      ...options.env,
      ...authEnv(options.auth, effectiveRelayOrigin),
    },
    files: seedFiles(files, enableBrowserOpener),
    cwd: "/work",
    ...(options.minutes === undefined ? {} : { timeoutMs: options.minutes * MS_PER_MINUTE }),
    ...(terminal === undefined ? {} : { tty: { ...terminal } }),
    ...(effectiveHasRelay ? { relay: `${effectiveRelayOrigin}${RELAY_PREFIX}` } : {}),
    ...(effectiveHasGateway ? { loopback: bridgeBase(effectiveRelayOrigin) } : {}),
    ...(hosted ? { stdin: "open" as const } : {}),
  };
}
