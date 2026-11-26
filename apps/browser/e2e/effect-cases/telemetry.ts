import type { Step, StepContext } from "claude-runtime/testing/mock-server.ts";
import { exportsOf, logAttribute, otlpRecords } from "./otlp.ts";
import type { EffectCase, RunView } from "./types.ts";

/** The prompt every telemetry case sends, longer than any length limit a case sets. */
const PROMPT = "probe the telemetry export settings";

/** The mock's reply once the scripted tool call is done, which Claude Code logs as the assistant's response. */
const REPLY = "scripted-tools-done";

/** The OTLP exporters pointed at the mock over HTTP/JSON, with short export intervals and every switch of the page or the run that would stop them overridden. */
export const EXPORTING: readonly string[] = [
  "DISABLE_TELEMETRY=0",
  "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=0",
  "OTEL_EXPORTER_OTLP_PROTOCOL=http/json",
  "OTEL_EXPORTER_OTLP_ENDPOINT={mock}",
  "OTEL_METRICS_EXPORTER=otlp",
  "OTEL_LOGS_EXPORTER=otlp",
  "OTEL_TRACES_EXPORTER=otlp",
  "OTEL_METRIC_EXPORT_INTERVAL=500",
  "OTEL_LOGS_EXPORT_INTERVAL=500",
];

/** Where Claude Code reads its managed settings file: the macOS path in a bundle built from the macOS release, the Linux one in a bundle built from the Linux release. */
const MANAGED_SETTINGS: readonly string[] = [
  "/Library/Application Support/ClaudeCode/managed-settings.json",
  "/etc/claude-code/managed-settings.json",
];

/** A setup run that writes the managed settings file at each path, so Claude Code resolves a managed settings source whichever release the bundle came from; the paths are outside the working directory, so the run skips the permission check. */
const MANAGED_SETUP: EffectCase["setup"] = {
  plan: (context) =>
    context.results.length === 0
      ? {
          tool: "Bash",
          input: {
            command: MANAGED_SETTINGS.map(
              (file) =>
                `mkdir -p "${file.slice(0, file.lastIndexOf("/"))}" && printf '%s' '{"cleanupPeriodDays":7}' > "${file}"`,
            ).join(" && "),
            description: "write a managed settings file",
          },
        }
      : undefined,
  flags: "--permission-mode bypassPermissions",
};

/** A Bash call, so the run logs a tool decision and a tool result. */
const BASH: Step = {
  tool: "Bash",
  input: { command: "echo probe-tool-output", description: "probe" },
};

/** A plan that makes the Bash call once, then finishes. */
function bashOnce(context: Readonly<StepContext>): Step | undefined {
  return context.results.length === 0 ? BASH : undefined;
}

/** A case on the first-party route in exact mode, where the page sets none of its own telemetry switches, with telemetry on and the exporters pointed at the mock, and `env` added. */
function exported(
  covers: string,
  env: readonly string[],
  shows: (view: Readonly<RunView>) => string | undefined,
): EffectCase {
  return {
    covers: [covers],
    firstParty: true,
    exact: true,
    flags: "-p --output-format stream-json --verbose --allowedTools Bash",
    env: ["CLAUDE_CODE_ENABLE_TELEMETRY=1", ...EXPORTING, ...env].join("\n"),
    prompt: PROMPT,
    plan: bashOnce,
    shows,
  };
}

/** Whether any record of the run's exports, of any kind, carries `key`. */
function anyCarries(view: Readonly<RunView>, key: string): boolean {
  return otlpRecords(view).some((record) => key in record.attributes);
}

/** Whether the run exported anything and no record carries `key`. */
function exportedWithout(view: Readonly<RunView>, key: string): boolean {
  return exportsOf(view).length > 0 && otlpRecords(view).length > 0 && !anyCarries(view, key);
}

/**
 * Cases for the OpenTelemetry settings: Claude Code's OTLP exporters send through Node's http, which the shims send as a fetch and the page server's relay carries to the mock, so what a setting changes in an export reaches the mock. Each `shows` reads a part of the export that is absent, redacted or of another length without the setting.
 */
export const TELEMETRY_CASES: readonly EffectCase[] = [
  exported("CLAUDE_CODE_ENABLE_TELEMETRY", [], (view) =>
    exportsOf(view).length > 0 ? "OTLP exports reached the mock" : undefined,
  ),
  exported("OTEL_LOG_USER_PROMPTS", ["OTEL_LOG_USER_PROMPTS=1"], (view) =>
    logAttribute(view, "user_prompt", "prompt") === PROMPT
      ? "the user_prompt event carries the prompt"
      : undefined,
  ),
  exported("OTEL_LOG_ASSISTANT_RESPONSES", ["OTEL_LOG_ASSISTANT_RESPONSES=1"], (view) =>
    logAttribute(view, "assistant_response", "response") === REPLY
      ? "the assistant_response event carries the reply"
      : undefined,
  ),
  exported("OTEL_LOG_TOOL_DETAILS", ["OTEL_LOG_TOOL_DETAILS=1"], (view) =>
    logAttribute(view, "tool_result", "tool_input")?.includes("probe-tool-output") === true
      ? "the tool_result event carries the tool's input"
      : undefined,
  ),
  exported(
    "OTEL_LOG_TOOL_CONTENT",
    ["OTEL_LOG_TOOL_CONTENT=1", "ENABLE_BETA_TRACING_DETAILED=1", "BETA_TRACING_ENDPOINT={mock}"],
    (view) =>
      otlpRecords(view).some(
        (record) => record.kind === "span" && record.events.includes("tool.output"),
      )
        ? "a tool span carries a tool.output event"
        : undefined,
  ),
  exported(
    "CLAUDE_CODE_OTEL_CONTENT_MAX_LENGTH",
    ["OTEL_LOG_ASSISTANT_RESPONSES=1", "CLAUDE_CODE_OTEL_CONTENT_MAX_LENGTH=10"],
    (view) =>
      logAttribute(view, "assistant_response", "response") === REPLY.slice(0, 10)
        ? "the logged reply cut to 10 characters"
        : undefined,
  ),
  {
    // Detailed beta tracing sends spans only when it is switched on and given an endpoint, so the case fails without either name.
    ...exported(
      "BETA_TRACING_ENDPOINT",
      ["ENABLE_BETA_TRACING_DETAILED=1", "BETA_TRACING_ENDPOINT={mock}"],
      (view) =>
        otlpRecords(view).some((record) => record.kind === "span")
          ? "spans reached the mock"
          : undefined,
    ),
    covers: ["BETA_TRACING_ENDPOINT", "ENABLE_BETA_TRACING_DETAILED"],
  },
  exported(
    "OTEL_METRICS_INCLUDE_RESOURCE_ATTRIBUTES",
    [
      "OTEL_METRICS_INCLUDE_RESOURCE_ATTRIBUTES=0",
      "OTEL_RESOURCE_ATTRIBUTES=probe.key=probe-value",
    ],
    (view) => {
      const records = otlpRecords(view);
      const onResource = records.some(
        (record) => record.kind === "resource" && "probe.key" in record.attributes,
      );
      const metrics = records.filter((record) => record.kind === "metric");

      return onResource &&
        metrics.length > 0 &&
        metrics.every((record) => !("probe.key" in record.attributes))
        ? "the resource attribute is on the resource and on no metric data point"
        : undefined;
    },
  ),
  {
    // A held export makes the shutdown flush wait for as long as the timeout allows, and Claude Code logs how long that was.
    ...exported(
      "CLAUDE_CODE_OTEL_SHUTDOWN_TIMEOUT_MS",
      ["CLAUDE_CODE_OTEL_SHUTDOWN_TIMEOUT_MS=100"],
      ({ files }) =>
        files.includes("flush timed out after 100ms")
          ? "the shutdown flush gave up after 100 ms"
          : undefined,
    ),
    flags:
      "-p --output-format stream-json --verbose --allowedTools Bash --debug-file /work/debug.txt",
    holdPaths: ["/v1/logs", "/v1/metrics", "/v1/traces"],
  },
  {
    // Claude Code logs which managed settings sources it resolved either way; the settings themselves only with the variable.
    ...exported("OTEL_LOG_MANAGED_SETTINGS", ["OTEL_LOG_MANAGED_SETTINGS=1"], (view) =>
      logAttribute(view, "managed_settings_resolved", "managed_settings.settings")?.includes(
        "cleanupPeriodDays",
      ) === true
        ? "the managed_settings_resolved event carries the settings"
        : undefined,
    ),
    setup: MANAGED_SETUP,
  },
  exported(
    "OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT",
    ["OTEL_LOG_USER_PROMPTS=1", "OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT=10"],
    (view) =>
      logAttribute(view, "assistant_response", "response") === REPLY.slice(0, 10)
        ? "the logged reply cut to 10 characters"
        : undefined,
  ),
  exported("OTEL_METRICS_INCLUDE_SESSION_ID", ["OTEL_METRICS_INCLUDE_SESSION_ID=0"], (view) =>
    exportedWithout(view, "session.id") ? "no record carries session.id" : undefined,
  ),
  exported("OTEL_METRICS_INCLUDE_VERSION", ["OTEL_METRICS_INCLUDE_VERSION=1"], (view) =>
    anyCarries(view, "app.version") ? "records carry app.version" : undefined,
  ),
  exported("OTEL_METRICS_INCLUDE_ENTRYPOINT", ["OTEL_METRICS_INCLUDE_ENTRYPOINT=1"], (view) =>
    anyCarries(view, "app.entrypoint") ? "records carry app.entrypoint" : undefined,
  ),
  exported("OTEL_RESOURCE_INCLUDE_HOST", ["OTEL_RESOURCE_INCLUDE_HOST=1"], (view) =>
    otlpRecords(view).some(
      (record) => record.kind === "resource" && "host.name" in record.attributes,
    )
      ? "the resource carries host.name"
      : undefined,
  ),
];
