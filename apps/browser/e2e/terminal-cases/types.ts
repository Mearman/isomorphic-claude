import type { MockOptions, Step, StepContext } from "claude-runtime/testing/mock-server.ts";
import type { SignInSpec, TerminalStep, TerminalView } from "../terminal-run.ts";

/** The settings and conditions of one terminal run, as a case gives them. */
export interface TerminalConditions {
  /** Extra variables, one `NAME=value` per line; `{mock}` stands for the mock model's address as the page reaches it, `{mockUrl}` for the mock's own origin. */
  readonly env?: string;
  /** How the mock model answers besides its script: faults, a Bedrock stream, the usage and text of its replies, an MCP server and a model list, held paths and the token its token endpoint hands out. A case with these gets a mock of its own. */
  readonly mock?: Readonly<
    Pick<
      MockOptions,
      | "fault"
      | "bedrockStream"
      | "inputTokens"
      | "reply"
      | "mcp"
      | "models"
      | "holdPaths"
      | "oauthToken"
    >
  >;
  /** The tool calls of a printed message sent before the interactive run, on the same page and after the conversation is reset, which prepare what the run needs at its start (settings under `/home/user`), because the page's files outlive one run. */
  readonly setup?: (context: Readonly<StepContext>) => Step | undefined;
  /** Print runs in exact mode made first on the same page, each with its words as its whole argument list, so what they leave (a server `claude mcp add` added) is there when the interactive run starts. `{mockUrl}` stands for the mock's own origin. */
  readonly commands?: readonly string[];
  /** Extra flags, as typed; `{mock}` stands for the same address as in `env`, `{mockUrl}` for the mock's own origin. */
  readonly flags?: string;
  /** Tool calls the mock model makes, one per turn, before it answers; without it the mock answers with text at once. */
  readonly plan?: (context: Readonly<StepContext>) => Step | undefined;
  /** What is done at the prompt; a message is sent when not given. */
  readonly steps?: readonly TerminalStep[];
  /** A screen the run shows in place of its prompt: the run is read there and stopped. */
  readonly stopAt?: RegExp;
  /** For a run whose first drawing is held back: the screen is read this long after the terminal opens, as `first`, and the run is stopped. */
  readonly heldMs?: number;
  /** Set when the run ends on its own before any prompt: it is read once it has. */
  readonly exits?: true;
  /** Runs with an Anthropic API key in place of the gateway: no base URL is set, so the CLI addresses the Anthropic API itself, which the page server relays to the shared mock. */
  readonly firstParty?: true;
  /** Set for a run ended with Stop once its steps are done, because it still has work `/exit` does not end at once. */
  readonly stops?: true;
  /** Runs under Claude Code's own sign-in, which sets no credential, so the run uses the login the page holds, or makes one. */
  readonly signIn?: true;
  /** With `stopAt`, completes the sign-in the run waits at there, as the person's browser would, and reads the run once it ends (see `SignInSpec`). */
  readonly completeSignIn?: Readonly<SignInSpec>;
  /** Runs in the page's exact mode: `flags` are the whole argument list, so they can start a subcommand such as `auth login`, which then never reaches the prompt: the case stops at `stopAt` or ends on its own, with or without its settings. */
  readonly exact?: true;
}

/** A flag or variable shown taking effect in an interactive run at the page's terminal. */
export interface TerminalEffectCase extends TerminalConditions {
  readonly kind: "effect";
  /** The manifest names the case shows taking effect. */
  readonly covers: readonly string[];
  /** Variables the case needs besides the ones under test, one `NAME=value` per line, given with or without them. */
  readonly given?: string;
  /** Flags the case needs besides the ones under test, as typed, given with or without them. */
  readonly givenFlags?: string;
  /** The commands run without the setting under test, for the run without it (`TERMINAL_WITHOUT=1`): a case whose setting is a flag of a setup command gives them. Defaults to `commands`. */
  readonly commandsWithout?: readonly string[];
  /** What the run showed of the effect, or undefined when it did not show it: it must be undefined for the same run without the setting. */
  readonly shows: (view: Readonly<TerminalView>) => string | undefined;
}

/** A recorded limit checked in interactive runs: the run with the settings and the same run without them must look and behave the same. */
export interface TerminalLimitCase {
  readonly kind: "limit";
  /** A short name for the case, used in its assertion. */
  readonly title: string;
  /** The variables under test, by manifest name, each with its value. */
  readonly env?: Readonly<Record<string, string>>;
  /** The flags under test, by manifest name, each with the words that follow it. */
  readonly flags?: Readonly<Record<string, string>>;
  /** What both runs are given. */
  readonly given?: TerminalConditions;
}

/** A recorded limit that is an observed failure: the run with the settings shows the failure the reason names, and the case fails when it no longer does. */
export interface TerminalFailureCase {
  readonly kind: "failure";
  /** A short name for the case, used in its assertion. */
  readonly title: string;
  /** The variables under test, by manifest name, each with its value. */
  readonly env?: Readonly<Record<string, string>>;
  /** The flags under test, by manifest name, each with the words that follow it. */
  readonly flags?: Readonly<Record<string, string>>;
  /** Variables the failure needs besides the ones under test, one `NAME=value` per line. */
  readonly given?: string;
  /** A run that does not reach its prompt: where it stops, that it ends on its own, or how long it is watched before it is read. */
  readonly stopAt?: RegExp;
  readonly exits?: true;
  readonly heldMs?: number;
  /** The failure, matched against the run's status and every screen read, one after another. */
  readonly shows: RegExp;
}

/** A case of the terminal effects script. */
export type TerminalCase = TerminalEffectCase | TerminalLimitCase | TerminalFailureCase;

/** The manifest names a case checks. */
export function terminalCaseNames(terminalCase: Readonly<TerminalCase>): readonly string[] {
  return terminalCase.kind === "effect"
    ? terminalCase.covers
    : [...Object.keys(terminalCase.env ?? {}), ...Object.keys(terminalCase.flags ?? {})];
}

/** How many interactive runs a case makes: two for a limit, which compares a run without the settings, and one for any other. */
export function runsOf(terminalCase: Readonly<TerminalCase>): number {
  return terminalCase.kind === "limit" ? 2 : 1;
}
