import type { Files, Scenario } from "./protocol.ts";

/** The settings a person edits next to the prompt, kept as typed text until a message is sent. */
export interface Options {
  readonly gateway: string;
  readonly model: string;
  readonly effort: string;
  readonly limit: string;
}

/** Options that have passed validation. */
export interface RunOptions {
  readonly port: number;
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

/** Checks the typed options: the gateway port is a whole number from 1024 to 65535, an empty effort means medium, an unusable limit means fifteen minutes. */
export function validateOptions(options: Options): Validation {
  const port = Number(options.gateway);
  if (!Number.isInteger(port) || port < MIN_PORT || port > MAX_PORT) {
    return {
      ok: false,
      message: `the gateway port is a number from ${String(MIN_PORT)} to ${String(MAX_PORT)}`,
    };
  }
  const minutes = Number(options.limit);

  return {
    ok: true,
    value: {
      port,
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
  /** The page's own origin, which proxies the gateway at `/gw/<port>`. */
  readonly origin: string;
}

/** The scenario for one message: the CLI arguments and environment of the earlier plain page, resuming `sessionId` when there is one. */
export function buildScenario({
  prompt,
  options,
  files,
  sessionId,
  origin,
}: ScenarioInput): Scenario {
  const seed: Files = {
    ...Object.fromEntries(SHIM_PROGRAMS.map((name) => [`/usr/bin/${name}`, SHIM_MARKER])),
    "/bin/bash": SHIM_MARKER,
    "/bin/sh": SHIM_MARKER,
    ...files,
  };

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
      HOME: "/home/user",
      PATH: "/usr/local/bin:/usr/bin:/bin",
      SHELL: "/bin/bash",
      USER: "user",
      TERM: "dumb",
      LANG: "C.UTF-8",
      ANTHROPIC_BASE_URL: `${origin}/gw/${String(options.port)}`,
      ANTHROPIC_API_KEY: "sk-throwaway-loopback-gateway",
      ANTHROPIC_MODEL: options.model,
      ANTHROPIC_SMALL_FAST_MODEL: options.model,
      CLAUDE_CODE_EFFORT_LEVEL: options.effort,
      DISABLE_AUTOUPDATER: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_TELEMETRY: "1",
    },
    files: seed,
    cwd: "/work",
    timeoutMs: options.minutes * MS_PER_MINUTE,
  };
}
