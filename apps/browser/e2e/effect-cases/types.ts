import type {
  MockOptions,
  RequestSummary,
  Step,
  StepContext,
  ToolResult,
} from "claude-runtime/testing/mock-server.ts";
import type { McpServer } from "claude-runtime/testing/mock-mcp.ts";

/** A public host a case names as a download for WebFetch: the page server's relay admits it, as its configuration lists it, and reaches the case's mock in its place. */
export const DOWNLOAD_HOST = "download.example.com";

/** The host Claude Code posts its error reports to, which the page server's relay admits in the effects script and sends to the case's mock in its place. */
export const ERROR_INTAKE_HOST = "http-intake.logs.us5.datadoghq.com";

/** The hosts besides Anthropic's that the effects script's page server relays, each to the mock of the case in progress. */
export const RELAYED_HOSTS: readonly string[] = [DOWNLOAD_HOST, ERROR_INTAKE_HOST];

/** What a case can see of the run it drove: everything the page and the mock model recorded. */
export interface RunView {
  /** The last request the CLI made for its own turn (one that carries tools), when it made one. */
  readonly request: Readonly<RequestSummary> | undefined;
  /** Every request the mock received during the run, the CLI's turns and its side requests alike. */
  readonly requests: readonly Readonly<RequestSummary>[];
  /** The raw stream-json output the CLI wrote, one JSON object per line; its `system` `init` line lists the tools, model, permission mode and more the CLI started with. */
  readonly raw: string;
  /** The page's final status for the run, such as `exit 0`. */
  readonly status: string;
  /** What each scripted tool call returned, in order, when the case has a `plan`. */
  readonly toolResults: readonly ToolResult[];
  /** What each tool call of the case's `after` run returned, in order; empty for a case without one. */
  readonly afterResults?: readonly ToolResult[];
  /** The page's file tree text after the run: every path under the working directory and what it holds. */
  readonly files: string;
}

/** The flags every setup run is given first: it passes every permission check, so it can write what the CLI guards, such as its configuration, the settings that declare hooks and directories outside the working one. A setup's own flags come after and may choose another mode. */
export const SETUP_PERMISSIONS = "--permission-mode bypassPermissions";

/** What a setup run is given besides its prompt. */
interface SetupSettings {
  /** The extra flags and variables of the setup run, with `{mock}` and `{mockPort}` standing for the mock it is sent to, and `{caseMock}` for the origin of the real run's mock, which a setup writes into what the real run reads. */
  readonly flags?: string;
  readonly env?: string;
}

/** A setup run: on a mock of its own, which plays its `plan`, or on the real run's mock, which plays only the case's own. */
export type SetupRun = SetupSettings &
  (
    | {
        /** The tool calls of the setup run; without it its mock answers with text at once. */
        readonly plan?: (context: Readonly<StepContext>) => Step | undefined;
        /** An MCP server the setup run's mock serves at `{mock}/mcp`. */
        readonly mcp?: McpServer;
        readonly onCaseMock?: never;
      }
    | {
        /** Sends the setup run to the real run's mock instead of one of its own, for what the CLI saves under the model's address and reads back only at the same one; the real run's view leaves the setup's requests out. */
        readonly onCaseMock: true;
        readonly plan?: never;
        readonly mcp?: never;
      }
  );

/** How the page hosts a run as an Agent SDK host: the prompt and each later message go to the run's open standard input, and the page answers its control requests. */
export interface HostedRun {
  /** Messages sent to the same process after the prompt, each once the CLI has answered the one before (or has written nothing for a while). */
  readonly followUps?: readonly string[];
  /** How the person answers each permission request the CLI sends the page; `"none"` leaves every one waiting. Defaults to `"allow"`. */
  readonly permissions?: "allow" | "deny" | "none";
  /** How long each permission request waits in the page before the person answers it, in milliseconds; at once when not given. */
  readonly answerAfterMs?: number;
  /** Leaves standard input open after the last message, so the run ends only when the CLI exits by itself or at the page's time limit; otherwise the input is ended once the last message has been answered. */
  readonly holdInput?: true;
}

/** A flag or variable the page passes to the CLI, and what the run shows when the CLI acted on it. */
export interface EffectCase {
  /** The manifest names this case shows taking effect: every one must be a supported entry, and the case must fail if the CLI stopped acting on any of them. */
  readonly covers: readonly string[];
  /** The extra flags typed into the page, as the user would type them. `{mock}` stands for the origin of the mock model, such as `http://127.0.0.1:41234`, and `{mockPort}` for its port. */
  readonly flags?: string;
  /** The extra environment variables typed into the page, one `NAME=value` per line. `{mock}` and `{mockPort}` are replaced as in `flags`. */
  readonly env?: string;
  /** Runs in the page's exact mode: the prompt and `flags` are the whole argument list and `env` the only variables, with none of the page's own options or defaults, so `flags` must ask for a print run (`-p`) and, for `raw` to hold stream-json lines, for `--output-format stream-json --verbose`. */
  readonly exact?: true;
  /** What the page's model field holds for the run; an empty string leaves the page's model out. Defaults to the page's own model. */
  readonly model?: string;
  /** Runs with an Anthropic API key in place of the gateway: no base URL is set, so the CLI addresses the Anthropic API itself, and the page server relays it to the case's mock. */
  readonly firstParty?: true;
  /** Runs under Claude Code's own sign-in: the page sets no credential and no base URL, so what the CLI signs in with is the case's own variables and settings, and the page server relays the Anthropic API to the case's mock. */
  readonly signIn?: true;
  /** Makes the mock answer the OAuth token endpoint with this access token (see `MockOptions.oauthToken`). */
  readonly oauthToken?: string;
  /** Runs with the page as the run's Agent SDK host (its SDK host toggle on): see `HostedRun`. In exact mode the flags must ask for stream-json input. */
  readonly host?: HostedRun;
  /** The prompt sent. Defaults to a line naming the case. */
  readonly prompt?: string;
  /** Makes the mock model walk scripted tool calls (Bash, Read, Write and so on, which run on the page's in-browser machine) one per turn, and finish with a text reply once it returns undefined. Without it the mock answers with text at once. */
  readonly plan?: (context: Readonly<StepContext>) => Step | undefined;
  /** Makes the mock model fail, stall or refuse some of the requests it receives (an HTTP 429 or 529, a stall that outlasts a timeout the case sets small, a dropped connection); called with the 1-based count of requests so far and the request's summary. Needs no `plan`. */
  readonly fault?: MockOptions["fault"];
  /** The text the mock answers a turn with in place of its own, for what the CLI reads in a reply, such as a suggested prompt, which it drops when it does not read as one. */
  readonly reply?: string;
  /** The input token count the mock's replies report, so a case can make the CLI see a full context window. */
  readonly inputTokens?: MockOptions["inputTokens"];
  /** The prompt-cache read every reply of the mock reports in its usage, so the CLI takes its cache to be warm. */
  readonly cacheReadTokens?: number;
  /** Makes the mock answer a Bedrock streaming request in AWS event-stream framing, so a Bedrock client gets a reply it accepts; `"untyped"` leaves the content type header out of that reply. */
  readonly bedrockStream?: "eventstream" | "untyped";
  /** Makes the mock serve an MCP server over HTTP at `{mock}/mcp` with these tools, so `--mcp-config` can declare a server that connects. */
  readonly mcp?: McpServer;
  /** Signs the page in with a subscription token instead of the gateway, with the case's mock standing for Anthropic's services behind the page server's relay. */
  readonly credential?: "oauthToken";
  /** The time limit the page puts on the run, in minutes, for a case that waits on a floor or timing of the CLI longer than the usual limit allows. */
  readonly minutes?: number;
  /** Makes the mock serve a plugin archive at `{mock}/plugin.zip` holding these files, by path, so `--plugin-url` has something to fetch. */
  readonly pluginZip?: Readonly<Record<string, string>>;
  /** Makes the mock hold every request for these paths unanswered, so a download the CLI makes from `{mock}` or `DOWNLOAD_HOST` ends only by the CLI's own deadline. */
  readonly holdPaths?: readonly string[];
  /** Makes the mock send 200 headers and an initial chunk for these paths, then stay silent until closed, so a download ends by the CLI's silence timeout. */
  readonly stallPaths?: readonly string[];
  /** Feature flags the mock serves where Claude Code downloads them on a first-party run, by name with the value each takes. */
  readonly features?: Readonly<Record<string, unknown>>;
  /** Signs in to a claude.ai account first, on the same page, with `claude auth login` given a refresh token, which the mock's token endpoint takes (see `SIGN_IN_LOGIN`), so the run under Claude Code's own sign-in (`signIn`) is signed in as an account. */
  readonly signedIn?: true;
  /** A run made first on the same page, whose tool `plan` prepares what the real run needs at startup (a `CLAUDE.md`, a plugin directory, settings files under `/home/user/.claude`), because the page's file system outlives one run. It runs in the case's mode, except that a case under Claude Code's own sign-in prepares on the gateway. */
  readonly setup?: SetupRun;
  /** A run made last on the same page, without a reset, for what only a later run can read, such as the size of the transcript the real run left. It is given none of the case's own flags or variables, and the view holds its tool results as `afterResults`. */
  readonly after?: Readonly<{
    flags?: string;
    plan: (context: Readonly<StepContext>) => Step | undefined;
  }>;
  /** What the run showed of the effect, as a short phrase, or undefined when it did not show it. It must be undefined when the flag or variable had no effect: a case that passes without the setting is not evidence. */
  readonly shows: (view: Readonly<RunView>) => string | undefined;
  /** Earliest Claude Code semver that supports this setting (inclusive). */
  readonly since?: string;
  /** Latest Claude Code semver that supports this setting (inclusive). */
  readonly until?: string;
}

/** Throws when a call of a setup run failed, such as one refused for want of permission: what the setup was to prepare is then not there, and a case read without it shows nothing about its settings. */
export function assertSetupRan(results: readonly Readonly<ToolResult>[]): void {
  const failed = results.find((result) => result.isError);
  if (failed !== undefined) throw new Error(`a setup run's tool call failed: ${failed.text}`);
}

/** The access token the mock's token endpoint hands a sign-in a case makes. */
export const SIGNED_IN_TOKEN = "mock-claude-ai-access-token";

/** The refresh token a sign-in a case makes gives `claude auth login`, which then signs in with no browser. */
export const SIGN_IN_REFRESH_TOKEN = "mock-claude-ai-refresh-token";

/** The scopes a claude.ai login asks for, as `claude auth login` asks for them by default. */
export const SIGN_IN_SCOPES =
  "user:inference user:profile user:sessions:claude_code user:mcp_servers";

/** The value of the request's header, or an empty string. */
export function header(request: Readonly<RequestSummary> | undefined, name: string): string {
  return request?.headers[name] ?? "";
}

/** The `init` message the CLI wrote first in its stream-json output, parsed, or undefined when there is none. */
export function initMessage(raw: string): Readonly<Record<string, unknown>> | undefined {
  for (const line of raw.split("\n")) {
    if (!line.includes('"subtype":"init"')) continue;
    const value: unknown = JSON.parse(line);
    if (typeof value === "object" && value !== null)
      return Object.fromEntries(Object.entries(value));
  }

  return undefined;
}

/** The final `result` message the CLI wrote in its stream-json output, parsed, or undefined when there is none. */
export function resultMessage(raw: string): Readonly<Record<string, unknown>> | undefined {
  for (const line of raw.split("\n").reverse()) {
    if (!line.includes('"type":"result"')) continue;
    try {
      const value: unknown = JSON.parse(line);
      if (typeof value === "object" && value !== null && Reflect.get(value, "type") === "result") {
        return Object.fromEntries(Object.entries(value));
      }
    } catch {
      continue;
    }
  }

  return undefined;
}
