import type { Step, StepContext } from "claude-runtime/testing/mock-server.ts";
import { OTLP_EXPORT, otlpRecords } from "./otlp.ts";
import { EXPORTING } from "./telemetry.ts";
import { initMessage, type EffectCase, type RunView } from "./types.ts";
import { EXCHANGED, PROFILE_DIR, writeProfile } from "./sign-in.ts";

/** The conditions a recorded reason states, given to both runs of a limit case: what the page, the mock model and the scripted tool calls do whether or not the settings under test are given. */
export type LimitConditions = Omit<EffectCase, "covers" | "shows">;

/**
 * Cases that assert a recorded limit: names the manifest records unsupported because the run the runner makes shows nothing of them. The effects script runs each case without and with its settings, under the conditions its reason states, and fails when the two runs differ, which is when the recorded reason has stopped being true and the names need examining again.
 */
export interface LimitCase {
  /** A short name for the case, used in its assertion. */
  readonly title: string;
  /** The variables under test, by manifest name, each with the value the run gives it. */
  readonly env?: Readonly<Record<string, string>>;
  /** The flags under test, by manifest name, each with the words that follow it (an empty string for a switch). */
  readonly flags?: Readonly<Record<string, string>>;
  /** What the reason says the run was tried under, given to both runs. */
  readonly given?: LimitConditions;
  /** The start of the status both runs end with, `exit 0` unless the reason says the run fails either way. */
  readonly status?: string;
  /** Set for a reason that says the run with the setting never reaches a turn: it must end having sent no request, and no run without it is compared. */
  readonly refused?: true;
  /** Set for a reason about what the run reports of itself between turns: the system messages of the stream are compared too. */
  readonly stream?: true;
  /** What the run with the settings shows that the reason says it cannot, or undefined while the reason holds: for a reason that names what never arrives, so that it arriving in both runs still fails the case. */
  readonly contradicts?: (given: Readonly<RunView>) => string | undefined;
}

/** Every manifest name a limit case checks. */
export function limitNames(limit: Readonly<LimitCase>): readonly string[] {
  return [...Object.keys(limit.env ?? {}), ...Object.keys(limit.flags ?? {})];
}

/** A scripted Bash call. */
function bash(command: string): Step {
  return { tool: "Bash", input: { command, description: "probe" } };
}

/** A plan that makes each of `calls` in turn, one per model turn, then finishes. */
function steps(...calls: readonly Step[]): (context: Readonly<StepContext>) => Step | undefined {
  return (context) => calls[context.results.length];
}

/** The requests of a run that went somewhere other than the model's messages endpoint, as `METHOD path`. */
function sideRequests(view: Readonly<RunView>, pattern: Readonly<RegExp>): readonly string[] {
  return view.requests
    .filter((request) => pattern.test(request.url))
    .map(({ method, url }) => `${method} ${url}`);
}

/** A contradiction naming the requests that matched, or undefined when none did. */
function noneOf(
  view: Readonly<RunView>,
  pattern: Readonly<RegExp>,
  what: string,
): string | undefined {
  const found = sideRequests(view, pattern);

  return found.length === 0 ? undefined : `${what}: ${found.join(", ")}`;
}

/** The tools the init line lists. */
function initTools(view: Readonly<RunView>): readonly string[] {
  const tools = initMessage(view.raw)?.["tools"];

  return Array.isArray(tools) ? tools.filter((tool) => typeof tool === "string") : [];
}

/** The path of Datadog's log intake, where Claude Code posts its error reports. */
const ERROR_INTAKE_PATH = /^\/api\/v2\/logs\b/u;

/** A first-party print run in exact mode with telemetry on and every OTLP exporter pointed at the mock, making one Bash call, as the telemetry cases run. */
const TELEMETRY_RUN = {
  firstParty: true,
  exact: true,
  flags: "-p --output-format stream-json --verbose --allowedTools Bash",
  env: ["CLAUDE_CODE_ENABLE_TELEMETRY=1", ...EXPORTING].join("\n"),
  plan: steps(bash("echo probe-tool-output")),
} as const satisfies LimitConditions;

/** The Bedrock route with the mock as its base URL and AWS signing skipped. */
const BEDROCK_ENV =
  "CLAUDE_CODE_USE_BEDROCK=1\nANTHROPIC_BEDROCK_BASE_URL={mock}\nAWS_REGION=us-east-1\nCLAUDE_CODE_SKIP_BEDROCK_AUTH=1\nCLAUDE_CODE_MAX_RETRIES=0";

/** The MCP config naming the mock's MCP server. */
const MCP_FLAGS = `--mcp-config '{"mcpServers":{"probe":{"type":"http","url":"{mock}/mcp"}}}'`;

/** The recorded limits the effects script checks. */
export const LIMIT_CASES: readonly LimitCase[] = [
  {
    // Each of these acts only on the interactive terminal interface: its rendering, its keys and pointer, its startup screen, its pickers, its notices and its slash commands.
    title: "interactive-interface settings",
    env: {
      CLAUDE_AX_PREPARK_MS: "50",
      CLAUDE_AX_STARTUP_QUIET_MS: "50",
      CLAUDE_CLIENT_PRESENCE_FILE: "/work/presence",
      CLAUDE_CODE_DISABLE_VIRTUAL_SCROLL: "1",
      CLAUDE_CODE_ENABLE_AWAY_SUMMARY: "1",
      CLAUDE_CODE_FORCE_STRIKETHROUGH: "1",
      CLAUDE_CODE_FORCE_TERMINAL_IMAGES: "1",
      CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS: "1000",
      CLAUDE_CODE_LOOP_KEEPALIVE: "1",
      CLAUDE_CODE_NONBLOCKING_STDOUT: "1",
      CLAUDE_CODE_SCROLL_SPEED: "3",
      CLAUDE_CODE_YOU_SHOULD_KNOW_DEBUG: "1",
      DISABLE_COST_WARNINGS: "1",
      DISABLE_EXTRA_USAGE_COMMAND: "1",
      DISABLE_INSTALLATION_CHECKS: "1",
      DISABLE_UPGRADE_COMMAND: "1",
      IS_DEMO: "1",
    },
  },
  {
    // Each of these belongs to a claude.ai cloud, Remote Control, desktop or review session, which a print run on the page never is.
    title: "cloud, Remote Control and review settings",
    env: {
      CCR_FORCE_BUNDLE: "1",
      CLAUDE_CODE_ARTIFACT_AUTO_OPEN: "0",
      CLAUDE_CODE_ARTIFACT_COMMENTS_AUTOREACT: "0",
      CLAUDE_CODE_BRIDGE_SESSION_ID: "probe-bridge",
      CLAUDE_CODE_DISABLE_SHIP: "1",
      CLAUDE_CODE_DISABLE_ULTRAREVIEW_TRUST_CHECK: "1",
      CLAUDE_CODE_ENABLE_SHARE_BUNDLE: "1",
      CLAUDE_REMOTE_CONTROL_SESSION_NAME_PREFIX: "probe",
    },
    flags: { "--remote-control-session-name-prefix": "probe" },
  },
  {
    // Without --environment, which the runner does not support, the CLI refuses each of these and ends the run before any request.
    title: "--correlation-id without --environment",
    flags: { "--correlation-id": "probe-correlation" },
    refused: true,
  },
  {
    title: "--metadata without --environment",
    flags: { "--metadata": "probe=1" },
    refused: true,
  },
  {
    title: "--ref without --environment",
    flags: { "--ref": "main" },
    refused: true,
  },
  {
    // The Artifact tool these configure or remove is not offered in a print run on this build.
    title: "artifact tool settings",
    env: {
      CLAUDE_CODE_ARTIFACT_COMMENTS: "1",
      CLAUDE_CODE_ARTIFACT_PUBLISH_EDITS: "1",
      CLAUDE_CODE_DISABLE_ARTIFACT: "1",
    },
    contradicts: (view: Readonly<RunView>): string | undefined => {
      const offered = initTools(view).filter((tool) => /artifact/iu.test(tool));

      return offered.length === 0 ? undefined : `the run offers ${offered.join(", ")}`;
    },
  },
  {
    // Each of these tunes a background-session supervisor, an SDK host or an interactive session that outlives one prompt, none of which a one-prompt print run has.
    title: "background-session and SDK-host settings",
    env: {
      CLAUDE_AGENT_SDK_MCP_NO_PREFIX: "1",
      CLAUDE_CODE_DISABLE_BG_EXIT_HANDOFF: "1",
      CLAUDE_CODE_DISABLE_BG_STABLE_PATH: "1",
      CLAUDE_CODE_DISABLE_MCP_TASK_BACKGROUND: "1",
      CLAUDE_CODE_DISABLE_PERMISSION_PROMPT_NOTIFY_HOOKS: "1",
      CLAUDE_CODE_EXIT_AFTER_STOP_DELAY: "100",
      CLAUDE_CODE_PROCESS_WRAPPER: "/usr/bin/env",
      CLAUDE_CODE_USER_DIALOG_TIMEOUT_MS: "100",
      CLAUDE_CODE_SYNC_SKILLS_INSTALL_TIMEOUT_MS: "100",
      CLAUDE_CODE_TRANSCRIPT_LOCAL_GC: "1",
    },
  },
  {
    // A federation profile written as the Workload Identity Federation reference lays it out, named by ANTHROPIC_PROFILE under Claude Code's own sign-in, is read (the run's init changes) but signs nothing in: the run ends not logged in having made no request, no token exchange among them.
    title: "a named Anthropic profile",
    given: {
      signIn: true,
      oauthToken: EXCHANGED,
      setup: { plan: writeProfile },
      env: `ANTHROPIC_CONFIG_DIR=${PROFILE_DIR}`,
    },
    env: { ANTHROPIC_PROFILE: "probe-profile" },
    refused: true,
  },
  {
    // Each of these acts on an account service or a package manager update the page's runs never reach: the run authenticates with the page's own key and reaches only the mock.
    title: "sign-in and account settings",
    env: {
      CLAUDE_CODE_PACKAGE_MANAGER_AUTO_UPDATE: "1",
      ENABLE_CLAUDEAI_MCP_SERVERS: "1",
    },
  },
  {
    // Each of these switches a report, a survey or a check that leaves no trace in what reaches the mock.
    title: "reporting and feedback settings",
    env: {
      CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: "1",
      CLAUDE_CODE_GATEWAY_MODEL_DISCOVERY_TIMEOUT_MS: "500",
      CLAUDE_CODE_SEND_FEEDBACK: "1",
    },
    flags: { "--prompt-suggestions": "" },
    contradicts: (view: Readonly<RunView>): string | undefined =>
      noneOf(view, /\/v1\/models\b/u, "the run asked for the model list"),
  },
  {
    // Each of these acts only on a feature this build does not switch on in a print run.
    title: "features a print run does not switch on: prompts",
    env: {
      CLAUDE_CODE_DISABLE_CFC_PROMPT: "1",
      CLAUDE_CODE_DISABLE_NOTIFICATION_PRESENCE_CHECK: "1",
      CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: "1",
    },
    flags: { "--no-chrome": "" },
  },
  {
    title: "features a print run does not switch on: code mode",
    env: { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1" },
  },
  {
    title: "features a print run does not switch on: subagent history and free-space warnings",
    env: {
      CLAUDE_CODE_SUBAGENT_HISTORY: "1",
      CLAUDE_CODE_WARN_DISK_FREE_GIB: "100000",
      CLAUDE_CODE_WARN_MEMORY_FREE_GIB: "100000",
    },
  },
  {
    // With every export held unanswered, a print run's one flush is the one at shutdown, which CLAUDE_CODE_OTEL_SHUTDOWN_TIMEOUT_MS bounds; this timeout changes nothing the mock receives or the run reports.
    title: "telemetry flush timeout",
    given: { ...TELEMETRY_RUN, holdPaths: ["/v1/logs", "/v1/metrics", "/v1/traces"] },
    env: { CLAUDE_CODE_OTEL_FLUSH_TIMEOUT_MS: "100" },
  },
  {
    // A run with an API key has no claude.ai account, so no record has an account to name.
    title: "telemetry account attribute",
    given: TELEMETRY_RUN,
    env: { OTEL_METRICS_INCLUDE_ACCOUNT_UUID: "1" },
    contradicts: (view: Readonly<RunView>): string | undefined =>
      otlpRecords(view).some((record) => "user.account_uuid" in record.attributes)
        ? "an exported record names an account"
        : undefined,
  },
  {
    // The page machine's git is a stand-in that answers every command but --version as outside a repository, so a run has no remote for the repository attributes to name.
    title: "telemetry repository attributes",
    given: {
      ...TELEMETRY_RUN,
      setup: {
        plan: steps(
          bash("git init && git remote add origin https://github.com/probe/repository.git"),
        ),
        flags: "--permission-mode bypassPermissions",
      },
    },
    env: { OTEL_METRICS_INCLUDE_REPOSITORY: "1" },
    contradicts: (view: Readonly<RunView>): string | undefined =>
      otlpRecords(view).some((record) => "vcs.repository.name" in record.attributes)
        ? "an exported record names the repository"
        : undefined,
  },
  {
    // An OTLP headers helper is a program Claude Code runs for each export's headers; with one set, the run exports nothing, so how often it is asked again changes nothing.
    title: "telemetry headers helper",
    given: {
      ...TELEMETRY_RUN,
      flags: `${TELEMETRY_RUN.flags} --settings '{"otelHeadersHelper":"sh /work/helper.sh"}'`,
      setup: {
        plan: steps({
          tool: "Write",
          input: { file_path: "/work/helper.sh", content: 'echo \'{"x-probe":"on"}\'\n' },
        }),
      },
    },
    env: { CLAUDE_CODE_OTEL_HEADERS_HELPER_DEBOUNCE_MS: "100" },
    contradicts: (view: Readonly<RunView>): string | undefined =>
      noneOf(view, OTLP_EXPORT, "an OTLP export reached the mock"),
  },
  {
    // On the Bedrock route with the mock as its base URL and signing skipped, the region of the small model, the credential cache and the model-access memory change nothing the mock receives.
    title: "Bedrock credential and model-access settings",
    given: { env: BEDROCK_ENV, bedrockStream: "eventstream" },
    env: {
      ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION: "eu-west-1",
      CLAUDE_CODE_SKIP_AWS_CRED_CACHE: "1",
      CLAUDE_CODE_SKIP_MODEL_ACCESS_MEMORY: "1",
    },
  },
  {
    // With a remote MCP server connected, the discovery cache keeps nothing on the page's file system, since it is tied to a logged-in account the page never has.
    title: "MCP discovery cache settings",
    given: {
      flags: MCP_FLAGS,
      mcp: { tools: [{ name: "echo", description: "Echoes.", output: "mcp-echoed" }] },
      plan: steps(bash("find /home/user/.claude /work -name '*cache*' | sort")),
    },
    env: {
      MCP_DISCOVERY_CACHE: "1",
      MCP_DISCOVERY_CACHE_MAX_STALE_S: "60",
      MCP_DISCOVERY_CACHE_STRIKES: "1",
      MCP_DISCOVERY_CACHE_TTL_S: "60",
    },
  },
  {
    // No plugin directory is created under the working or home directory with or without these.
    title: "plugin directory settings",
    given: { plan: steps(bash("find /home/user/.claude /work -name '*plugin*' | sort")) },
    env: {
      CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1",
      CLAUDE_CODE_PLUGIN_CACHE_DIR: "/work/plugin-cache",
      CLAUDE_CODE_PLUGIN_SEED_DIR: "/work/plugin-seed",
    },
  },
  {
    // The browser's fetch sets accept-encoding itself and forbids a page to change it, so asking for uncompressed responses changes nothing the mock receives.
    title: "response compression settings",
    given: { plan: steps(bash("seq 1 100000")) },
    env: { CLAUDE_CODE_DISABLE_RESPONSE_COMPRESSION: "1" },
  },
  {
    // A slash command of the terminal interface is answered as unavailable in a print run, with or without the variable that removes it.
    title: "the /feedback command",
    given: { prompt: "/feedback" },
    env: { DISABLE_FEEDBACK_COMMAND: "1" },
  },
  {
    // The descriptions and capability lists of the aliases feed the interactive pickers; with the alias pointed at a custom id they change nothing a print run sends.
    title: "Opus alias descriptions and capabilities",
    given: {
      flags: "--model opus --effort high",
      env: "ANTHROPIC_DEFAULT_OPUS_MODEL=probe-opus-id",
    },
    env: {
      ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES: "effort,thinking,adaptive_thinking",
    },
  },
  {
    title: "Sonnet alias description",
    given: {
      flags: "--model sonnet --effort high",
      env: "ANTHROPIC_DEFAULT_SONNET_MODEL=probe-sonnet-id",
    },
    env: { ANTHROPIC_DEFAULT_SONNET_MODEL_DESCRIPTION: "PROBE-SONNET-DESCRIPTION" },
  },
  {
    title: "Haiku alias capabilities",
    given: {
      flags: "--model haiku --effort high",
      env: "ANTHROPIC_DEFAULT_HAIKU_MODEL=probe-haiku-id",
    },
    env: {
      ANTHROPIC_DEFAULT_HAIKU_MODEL_SUPPORTED_CAPABILITIES: "effort,thinking,adaptive_thinking",
    },
  },
  {
    title: "Fable alias description",
    given: { flags: "--model fable", env: "ANTHROPIC_DEFAULT_FABLE_MODEL=probe-fable-id" },
    env: { ANTHROPIC_DEFAULT_FABLE_MODEL_DESCRIPTION: "PROBE-FABLE-DESCRIPTION" },
  },
  {
    title: "custom model option",
    given: { flags: "--model probe-custom-model --effort high" },
    env: {
      ANTHROPIC_CUSTOM_MODEL_OPTION_SUPPORTED_CAPABILITIES: "effort,thinking",
    },
  },
  {
    // A nested session is still saved, so forcing persistence changes nothing on the page.
    title: "session persistence in a nested session",
    given: {
      env: "CLAUDE_CODE_CHILD_SESSION=1",
      plan: steps(bash("find /home/user/.claude/projects/-work -name '*.jsonl' | wc -l")),
    },
    env: { CLAUDE_CODE_FORCE_SESSION_PERSISTENCE: "1" },
  },
  {
    // The variables the CLI sets for its own tool subprocesses: a Bash step sees the CLI's own values whatever the page passed.
    title: "the CLI's own session variables",
    given: {
      plan: steps(bash('echo "id=$CLAUDE_CODE_SESSION_ID shell=$0"; ls -R /work/job 2>&1')),
    },
    env: {
      CLAUDE_CODE_SESSION_ID: "probe-session-id",
      CLAUDE_JOB_DIR: "/work/job",
    },
  },
  {
    // The PowerShell tool refuses to remove the home directory with or without the variable.
    title: "PowerShell removal check",
    given: {
      env: "CLAUDE_CODE_USE_POWERSHELL_TOOL=1",
      plan: ({ toolNames, results }) =>
        toolNames.includes("PowerShell") && results.length === 0
          ? { tool: "PowerShell", input: { command: "rmdir /home/user" } }
          : undefined,
    },
    env: { CLAUDE_CODE_DISABLE_POWERSHELL_CMD_RM_DENY: "1" },
  },
  {
    // Inline shell forms that remove files run without an approval prompt in a print run, so the stricter prompt has nowhere to show.
    title: "inline shell removal prompt",
    given: {
      plan: steps(
        bash("sh -c 'rm -f /work/none-1'"),
        bash('bash -c "eval rm -f /work/none-2"'),
        bash('F=rm; sh -c "$F -f /work/none-3"'),
      ),
    },
    env: { CLAUDE_CODE_STRICT_INLINE_SHELL_RM_PROMPT: "1" },
  },
  {
    // WebFetch is refused under the page's permission mode, so no download runs for this to cache.
    title: "WebFetch cache",
    given: {
      plan: steps({ tool: "WebFetch", input: { url: "https://example.com/", prompt: "probe" } }),
    },
    env: { CLAUDE_CODE_WEBFETCH_CACHE_TTL_MS: "100" },
  },
  {
    // Auto mode reports its safety check unavailable and asks no classifier, so the model it would use and the server switch change nothing.
    title: "auto mode",
    given: { flags: "--permission-mode auto", plan: steps(bash("echo hi")) },
    env: {
      CLAUDE_CODE_AUTO_MODE_MODEL: "probe-classifier",
      CLAUDE_CODE_ENABLE_AUTO_MODE: "1",
    },
    flags: { "--enable-auto-mode": "" },
    contradicts: (view: Readonly<RunView>): string | undefined => {
      const asked = view.requests.filter(
        (request) => request.url.startsWith("/v1/messages") && request.toolCount === 0,
      );

      return asked.length === 0 ? undefined : `${String(asked.length)} requests without tools`;
    },
  },
  {
    // The window does not change when the CLI compacts here, unlike the percentage threshold.
    title: "auto-compact window",
    given: { inputTokens: 50_000, plan: steps(bash("echo hi")) },
    env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "3000" },
  },
  {
    // A Bash step's result and stream are the same with this: the head starts it turns off run only on Windows, or for a PowerShell tool the page's machine does not have.
    title: "shell head start",
    given: { plan: steps(bash("echo more >> /work/a.txt")) },
    env: { CLAUDE_CODE_DISABLE_SHELL_HEAD_START: "1" },
  },
  {
    // A startup refusal writes the same text and no result message with or without the variable.
    title: "startup failure results",
    given: { flags: "--permission-mode probe-not-a-mode" },
    status: "exit 1",
    env: { CLAUDE_CODE_STARTUP_FAILURE_RESULTS: "1" },
  },
  {
    // With the proxies at a port nothing listens on the run sends nothing, and a no-proxy list of every host does not let it past.
    title: "proxy bypass list",
    given: { env: "HTTPS_PROXY=http://127.0.0.1:9\nHTTP_PROXY=http://127.0.0.1:9" },
    status: "exit 1",
    env: { NO_PROXY: "*" },
  },
  {
    // The deadlines on a stream that sends nothing do not run on this connection: a first byte held 10 s is waited for with and without them.
    title: "first-byte stall deadlines",
    given: { fault: (attempt) => (attempt === 1 ? { stallMs: 10_000 } : undefined) },
    env: {
      CLAUDE_ENABLE_BYTE_WATCHDOG: "1",
      CLAUDE_ENABLE_STREAM_WATCHDOG: "1",
      CLAUDE_STREAM_FIRST_BYTE_TIMEOUT_MS: "1500",
      CLAUDE_CODE_NONSTREAMING_TIMEOUT_RETRIES: "0",
    },
  },
  {
    // With the first connection dropped the CLI makes the same two requests with and without the fallback.
    title: "non-streaming fallback",
    given: { fault: (attempt) => (attempt === 1 ? { drop: true } : undefined) },
    env: { CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: "1" },
  },
  {
    // An MCP server whose initialize is held 20 s still connects with a 2 s connect timeout, and a call held 20 s still returns with a 3 s idle timeout.
    title: "MCP timeouts",
    given: {
      flags: MCP_FLAGS,
      mcp: {
        initializeDelayMs: 20_000,
        tools: [{ name: "echo", description: "Echoes.", output: "mcp-echoed", delayMs: 20_000 }],
      },
      plan: ({ toolNames, results }) =>
        toolNames.includes("mcp__probe__echo") && results.length === 0
          ? { tool: "mcp__probe__echo", input: {} }
          : undefined,
    },
    env: { MCP_CONNECT_TIMEOUT_MS: "2000", CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: "3000" },
  },
  {
    // The in-browser file system has no automounter for upward path lookups to wait on.
    title: "automount roots",
    given: { plan: steps(bash("ls /work")) },
    env: { CLAUDE_CODE_AUTOMOUNT_ROOTS: "/work" },
  },
  {
    // With the container credentials endpoint held open by the mock, the Bedrock run gives up the same way whatever its credential chain timeout.
    title: "AWS credential chain timeout",
    given: {
      env: "CLAUDE_CODE_USE_BEDROCK=1\nANTHROPIC_BEDROCK_BASE_URL={mock}\nAWS_REGION=us-east-1\nAWS_CONTAINER_CREDENTIALS_FULL_URI={mock}/creds\nCLAUDE_CODE_MAX_RETRIES=0",
      fault: (attempt) => (attempt === 1 ? { stallMs: 30_000 } : undefined),
    },
    status: "exit 1",
    env: { CLAUDE_CODE_AWS_CHAIN_RESOLVE_TIMEOUT_MS: "3000" },
  },
  {
    // A background subagent whose reply is held reports the same session states with the variable at 0 as without it.
    title: "background task state reports",
    stream: true,
    given: {
      env: "CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1",
      plan: ({ toolNames, results }) =>
        toolNames.includes("Agent") && results.length === 0
          ? {
              tool: "Agent",
              input: {
                description: "probe",
                prompt: "say hi",
                subagent_type: "general-purpose",
                run_in_background: true,
              },
            }
          : undefined,
    },
    env: { CLAUDE_CODE_BG_TASKS_REPORT_RUNNING: "0" },
  },
  {
    // A run resumed after one that loaded a deferred tool offers the same tools and deferred list either way.
    title: "deferred tool resume",
    given: {
      setup: {
        plan: ({ results }) =>
          results.length === 0
            ? { tool: "ToolSearch", input: { query: "select:WebSearch" } }
            : undefined,
      },
    },
    env: { CLAUDE_CODE_DISABLE_DEFERRED_TOOL_RESUME: "1" },
  },
  {
    // On the Bedrock route a 403 naming denied access to the default model ends the run after one request, with or without the fallback.
    title: "model access fallback",
    given: {
      env: "CLAUDE_CODE_USE_BEDROCK=1\nANTHROPIC_BEDROCK_BASE_URL={mock}\nAWS_REGION=us-east-1\nCLAUDE_CODE_SKIP_BEDROCK_AUTH=1\nCLAUDE_CODE_MAX_RETRIES=0",
      fault: () => ({
        status: 403,
        error: {
          type: "access_denied_exception",
          message: "You don't have access to the model with the specified model ID.",
        },
      }),
    },
    status: "exit 1",
    env: { CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK: "1" },
  },
  {
    // A skill written under each managed-skills directory a Linux machine could have loads in neither run.
    title: "managed skills",
    given: {
      setup: {
        plan: steps(
          bash(
            [
              "/etc/claude-code/.claude/skills/probe-policy",
              "/etc/claude-code/skills/probe-policy",
              "/usr/share/claude-code/.claude/skills/probe-policy",
              "/home/user/.config/claude-code/.claude/skills/probe-policy",
            ]
              .map(
                (dir) =>
                  `mkdir -p ${dir} && printf -- '---\\nname: probe-policy\\ndescription: probe\\n---\\nbody\\n' > ${dir}/SKILL.md`,
              )
              .join(" && "),
          ),
        ),
      },
    },
    env: { CLAUDE_CODE_DISABLE_POLICY_SKILLS: "1" },
    contradicts: (view: Readonly<RunView>): string | undefined =>
      JSON.stringify(initMessage(view.raw)?.["skills"] ?? []).includes("probe-policy")
        ? "a managed skill loaded"
        : undefined,
  },
  {
    // A skill added under the project's skills directory during a run is not picked up by a later turn of the same run.
    title: "plugin and skill directory watching",
    given: {
      plan: steps(
        bash(
          "mkdir -p /work/.claude/skills/probe-watch && printf -- '---\\nname: probe-watch\\ndescription: probe\\n---\\nbody\\n' > /work/.claude/skills/probe-watch/SKILL.md",
        ),
        bash("sleep 2; echo later"),
      ),
    },
    env: { CLAUDE_CODE_PLUGIN_DIR_WATCH: "1" },
  },
  {
    // The tool memory cap is built from a cgroup the in-browser machine does not have.
    title: "tool memory cap",
    given: { plan: steps(bash("echo hi")) },
    env: { CLAUDE_CODE_TOOL_MEMORY_LIMIT: "100M", CLAUDE_CODE_TOOL_MEMORY_CGROUP_EXCLUDE: "bash" },
  },
  {
    // A Workflow call in a print run starts no agent either way, so there is nothing to bound or space.
    title: "workflow agent limits",
    given: {
      flags: "--permission-mode bypassPermissions",
      plan: ({ toolNames, results }) =>
        toolNames.includes("Workflow") && results.length === 0
          ? {
              tool: "Workflow",
              input: { script: "await Promise.all([agent('say hi'), agent('say hi')])" },
            }
          : undefined,
    },
    env: {
      CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS: "1",
      CLAUDE_CODE_WORKFLOW_PREFIX_STAGGER_MS: "100",
    },
  },
  {
    // A Write outside the working directory needs no permission prompt in the page run, so there is no prompt to route.
    title: "permission prompt routing",
    given: {
      plan: steps({ tool: "Write", input: { file_path: "/tmp/probe-outside.txt", content: "x" } }),
    },
    flags: { "--permission-prompts": "none" },
  },
  {
    // Claude Code ignores development channels in a print run.
    title: "development channels",
    flags: { "--dangerously-load-development-channels": "server:probe" },
  },
  {
    // With a goal set and a background subagent whose reply is held for 100 s, no goal check-in reaches the model at the shortest interval, a minute.
    title: "goal check-in interval",
    given: {
      prompt: "/goal finish the probe",
      plan: ({ toolNames, results }) =>
        toolNames.includes("Agent") && results.length === 0
          ? {
              tool: "Agent",
              input: {
                description: "probe",
                prompt: "say hi",
                subagent_type: "general-purpose",
                run_in_background: true,
              },
            }
          : undefined,
      fault: (attempt) => (attempt === 2 ? { stallMs: 100_000 } : undefined),
    },
    env: { CLAUDE_CODE_GOAL_CHECKIN_MINUTES: "1" },
  },
  {
    // Claude Code's HTTP client reaches the page server's relay, which sends Datadog's log intake to the mock, yet a first-party run with the error-report flag served and an API error on its first request posts no report there, so there is nothing for the variable to stop.
    title: "error reporting",
    given: {
      firstParty: true,
      exact: true,
      flags: "-p --output-format stream-json --verbose",
      features: { tengu_orford_ness: true },
      fault: (attempt) => (attempt === 1 ? { status: 500 } : undefined),
    },
    env: { DISABLE_ERROR_REPORTING: "1" },
    contradicts: (view: Readonly<RunView>): string | undefined =>
      noneOf(view, ERROR_INTAKE_PATH, "an error report reached the mock"),
  },
  {
    // In a print run the CLI runs the turn as usual: it resumes no linked session and starts no Remote Control session.
    title: "print-run flags for linked and Remote Control sessions",
    flags: { "--remote-control": "" },
  },
  ...(
    [
      ["--cloud", "probe"],
      ["--remote", "probe"],
      ["--desktop", ""],
      ["--teleport", ""],
      ["--environment", "ccpool_probe"],
      ["--tmux", ""],
    ] as const
  ).map(([flag, value]): LimitCase => ({
    // Each of these leaves the print run for a cloud session, the desktop app, a picker or a terminal session, so the run never reaches a turn.
    title: `${flag} reaches no turn`,
    flags: { [flag]: value },
    refused: true,
  })),
];
