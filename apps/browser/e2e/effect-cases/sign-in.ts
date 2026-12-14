import type { RequestSummary, StepContext, Step } from "claude-runtime/testing/mock-server.ts";
import { MOCK_ACCOUNT_UUID } from "claude-runtime/testing/service-answers.ts";
import { otlpRecords } from "./otlp.ts";
import { EXPORTING } from "./telemetry.ts";
import {
  SIGN_IN_REFRESH_TOKEN,
  SIGN_IN_SCOPES,
  SIGNED_IN_TOKEN,
  type EffectCase,
  type RunView,
} from "./types.ts";

/** A made-up key of an Anthropic API key's shape, typed by the person under Claude Code's own sign-in. */
const TYPED_KEY = "sk-ant-api03-typed-probe-key";

/** A made-up bearer token, typed the same way. */
const TYPED_TOKEN = "typed-probe-bearer-token";

/** The access token the mock's token endpoint hands out for an exchange it accepts. */
export const EXCHANGED = "mock-federated-access-token";

/** What a federation exchange is given: the rule and organisation that name it, and the identity token it trades. */
const FEDERATION =
  "ANTHROPIC_FEDERATION_RULE_ID=probe-rule\nANTHROPIC_ORGANIZATION_ID=probe-org\nANTHROPIC_IDENTITY_TOKEN=probe.identity.jwt";

/** The Anthropic configuration directory the profile limit writes, under the working directory the page keeps. */
export const PROFILE_DIR = "/work/probe-anthropic";

/** An isolated config directory and counter file for testing `customHeadersHelper` TTL refresh without affecting other runs' settings. */
const CUSTOM_HEADERS_CONFIG_DIR = "/work/probe-custom-headers-config";
const CUSTOM_HEADERS_STATE = "/work/probe-custom-headers-count";
const COUNTING_HEADERS_HELPER = `n=$(cat ${CUSTOM_HEADERS_STATE} 2>/dev/null || echo 0); n=$((n+1)); echo $n > ${CUSTOM_HEADERS_STATE}; printf '{"x-probe-run":"run-%d"}\\n' "$n"`;

/** A federation profile, as the Workload Identity Federation reference lays one out (`configs/<profile>.json`), whose identity token is a file beside it. */
const PROFILE = JSON.stringify({
  version: "1.0",
  authentication: {
    type: "oidc_federation",
    federation_rule_id: "probe-rule",
    identity_token: { source: "file", path: `${PROFILE_DIR}/identity-token` },
  },
  organization_id: "probe-org",
});

/** A setup run's plan that writes the profile and its identity token. */
export function writeProfile({ results }: Readonly<StepContext>): Step | undefined {
  return results.length === 0
    ? {
        tool: "Bash",
        input: {
          command: `mkdir -p ${PROFILE_DIR}/configs && printf '%s' '${PROFILE}' > ${PROFILE_DIR}/configs/probe-profile.json && printf '%s' probe.identity.jwt > ${PROFILE_DIR}/identity-token`,
        },
      }
    : undefined;
}

/** `claude mcp add` of an HTTP MCP server named `name` that signs in with OAuth, declared with a client id and asking for its client secret. Each case names its own server: the page's files outlive a run, and a name already added is refused. */
function addOAuthServer(name: string): string {
  return `mcp add --transport http --client-id probe-client --client-secret ${name} http://127.0.0.1:9/mcp`;
}

/** The model requests of a run, under whatever base path they were sent to. */
function messages(view: Readonly<RunView>): readonly Readonly<RequestSummary>[] {
  return view.requests.filter((request) => request.url.includes("/v1/messages"));
}

/** The model requests that carried `authorization: Bearer <token>`. */
function bearing(view: Readonly<RunView>, token: string): readonly Readonly<RequestSummary>[] {
  return messages(view).filter((request) => request.auth.authorization === `Bearer ${token}`);
}

/** The token endpoint requests of a run. */
function exchanges(view: Readonly<RunView>): readonly Readonly<RequestSummary>[] {
  return view.requests.filter((request) => request.form !== undefined);
}

/** An `apiKeyHelper` that prints a new key each time it runs, counting its runs in a file under the working directory. */
const COUNTING_HELPER =
  "n=$(cat /work/helper-runs 2>/dev/null || echo 0); n=$((n+1)); echo $n > /work/helper-runs; echo probe-helper-key-$n";

/** A plan of two Bash calls, so the run asks the model three times. */
function twoCalls({ results }: Readonly<StepContext>): Step | undefined {
  return results.length < 2 ? { tool: "Bash", input: { command: "echo step" } } : undefined;
}

/** The credentials each model request of a run carried, as one key or token each. */
function credentialsOf(view: Readonly<RunView>): readonly string[] {
  return messages(view).map((request) => request.auth.apiKey ?? request.auth.authorization ?? "");
}

/**
 * Cases that show the CLI's own ways of signing in taking effect once the page sets no credential of its own (Claude Code's own sign-in): the variables the credential control otherwise owns, typed by the person, a federation exchange against the mock's token endpoint and an `apiKeyHelper`'s refresh. And cases of `claude mcp add`, a subcommand only exact mode can start, that read a client secret for an OAuth MCP server.
 */
export const SIGN_IN_CASES: readonly EffectCase[] = [
  {
    covers: ["ANTHROPIC_API_KEY"],
    signIn: true,
    env: `ANTHROPIC_API_KEY=${TYPED_KEY}`,
    shows: (view) =>
      messages(view).some((request) => request.auth.apiKey === TYPED_KEY)
        ? "x-api-key carried the typed key"
        : undefined,
  },
  {
    covers: ["ANTHROPIC_AUTH_TOKEN"],
    signIn: true,
    env: `ANTHROPIC_AUTH_TOKEN=${TYPED_TOKEN}`,
    shows: (view) =>
      bearing(view, TYPED_TOKEN).length > 0 ? "a bearer header carried the token" : undefined,
  },
  {
    covers: ["CLAUDE_CODE_OAUTH_TOKEN"],
    signIn: true,
    env: `CLAUDE_CODE_OAUTH_TOKEN=${TYPED_TOKEN}`,
    shows: (view) =>
      bearing(view, TYPED_TOKEN).length > 0 ? "a bearer header carried the token" : undefined,
  },
  {
    covers: ["ANTHROPIC_BASE_URL"],
    signIn: true,
    // The base URL's own path shows the request went to it, not to the Anthropic API the relay would otherwise reach the same mock as.
    env: `ANTHROPIC_BASE_URL={mock}/probe-base\nANTHROPIC_API_KEY=${TYPED_KEY}`,
    shows: (view) =>
      view.requests.some((request) => request.url.startsWith("/probe-base/v1/messages"))
        ? "the model request went to the base URL's path"
        : undefined,
  },
  {
    covers: ["ANTHROPIC_FEDERATION_RULE_ID", "ANTHROPIC_ORGANIZATION_ID"],
    signIn: true,
    oauthToken: EXCHANGED,
    env: FEDERATION,
    shows: (view) =>
      exchanges(view).length > 0 && bearing(view, EXCHANGED).length > 0
        ? "the identity token was exchanged and the model called with the exchanged token"
        : undefined,
  },
  {
    covers: ["ANTHROPIC_WORKSPACE_ID"],
    signIn: true,
    oauthToken: EXCHANGED,
    env: `${FEDERATION}\nANTHROPIC_WORKSPACE_ID=probe-workspace`,
    shows: (view) =>
      exchanges(view).some((request) =>
        Object.values(request.form ?? {}).includes("probe-workspace"),
      )
        ? "the exchange named the workspace"
        : undefined,
  },
  {
    covers: ["ANTHROPIC_PROFILE"],
    signIn: true,
    oauthToken: EXCHANGED,
    setup: { plan: writeProfile },
    // With no profile named, no active_config file and no profile called `default`, the CLI has nothing to sign in with.
    env: `ANTHROPIC_CONFIG_DIR=${PROFILE_DIR}\nANTHROPIC_PROFILE=probe-profile`,
    shows: (view) =>
      exchanges(view).length > 0 && bearing(view, EXCHANGED).length > 0
        ? "the named profile's identity token was exchanged and the model called with the exchanged token"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_API_KEY_HELPER_TTL_MS"],
    signIn: true,
    flags: `--settings '${JSON.stringify({ apiKeyHelper: COUNTING_HELPER })}'`,
    env: "CLAUDE_CODE_API_KEY_HELPER_TTL_MS=1",
    plan: twoCalls,
    shows: (view: Readonly<RunView>): string | undefined => {
      const seen = new Set(credentialsOf(view));

      return seen.size > 1 && [...seen].every((key) => key.includes("probe-helper-key-"))
        ? "the helper ran again once its key had expired"
        : undefined;
    },
  },
  {
    covers: ["MCP_CLIENT_SECRET"],
    exact: true,
    prompt: "",
    flags: addOAuthServer("probe-oauth-server"),
    env: "MCP_CLIENT_SECRET=probe-client-secret",
    // Without the variable and with no terminal to prompt at, the CLI refuses: it asks for the variable by name.
    shows: ({ status, raw }) =>
      status === "exit 0" && raw.includes("Added HTTP MCP server probe-oauth-server")
        ? "the server was added with the secret from the variable"
        : undefined,
  },
  {
    covers: ["--client-secret"],
    exact: true,
    prompt: "",
    flags: addOAuthServer("probe-secret-server"),
    // With the flag and neither a terminal to prompt at nor MCP_CLIENT_SECRET, the CLI asks for the secret and refuses; without the flag it adds the server, asking for nothing.
    shows: ({ status, raw }) =>
      status.startsWith("exit 1") && raw.includes("No TTY available to prompt for client secret")
        ? "the CLI asked for the server's client secret"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_OAUTH_REFRESH_TOKEN"],
    signIn: true,
    exact: true,
    prompt: "",
    flags: "auth login",
    oauthToken: SIGNED_IN_TOKEN,
    env: `CLAUDE_CODE_OAUTH_REFRESH_TOKEN=${SIGN_IN_REFRESH_TOKEN}\nCLAUDE_CODE_OAUTH_SCOPES=${SIGN_IN_SCOPES}`,
    // With a refresh token, and the scopes it was issued with, which it needs, `claude auth login` trades it for a token and reads the account, with no browser; without one it prints the address to sign in at and waits.
    shows: (view) =>
      view.status === "exit 0" &&
      view.raw.includes("Login successful") &&
      exchanges(view).some(
        (request) => request.form?.["refresh_token"] === SIGN_IN_REFRESH_TOKEN,
      ) &&
      view.requests.some(
        (request) =>
          request.url.startsWith("/api/oauth/profile") &&
          request.auth.authorization === `Bearer ${SIGNED_IN_TOKEN}`,
      )
        ? "signed in with the refresh token, and read the account with the token it got"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_OAUTH_SCOPES"],
    signIn: true,
    exact: true,
    prompt: "",
    flags: "auth login",
    oauthToken: SIGNED_IN_TOKEN,
    env: `CLAUDE_CODE_OAUTH_REFRESH_TOKEN=${SIGN_IN_REFRESH_TOKEN}\nCLAUDE_CODE_OAUTH_SCOPES=user:inference user:profile`,
    // A refresh token needs the scopes it was issued with: without the variable the login refuses and asks for it, and with it the token request asks for those scopes.
    shows: (view) =>
      exchanges(view).some((request) => request.form?.["scope"] === "user:inference user:profile")
        ? "the token request asked for the named scopes"
        : undefined,
  },
  {
    covers: ["OTEL_METRICS_INCLUDE_ACCOUNT_UUID"],
    signedIn: true,
    signIn: true,
    exact: true,
    flags: "-p --output-format stream-json --verbose",
    env: [
      "CLAUDE_CODE_ENABLE_TELEMETRY=1",
      ...EXPORTING,
      "OTEL_METRICS_INCLUDE_ACCOUNT_UUID=0",
    ].join("\n"),
    // Signed in to an account, every record names it unless the variable turns that off.
    shows: (view: Readonly<RunView>): string | undefined => {
      const records = otlpRecords(view).filter((record) => record.kind !== "resource");

      return bearing(view, SIGNED_IN_TOKEN).length > 0 &&
        records.length > 0 &&
        records.every((record) => record.attributes["user.account_uuid"] !== MOCK_ACCOUNT_UUID)
        ? "signed in, and no record names the account"
        : undefined;
    },
  },
  {
    covers: ["CLAUDE_CODE_ATTRIBUTION_PROJECT"],
    signedIn: true,
    signIn: true,
    exact: true,
    flags: "-p --output-format stream-json --verbose",
    env: "CLAUDE_CODE_ATTRIBUTION_PROJECT=4b1d7e2a-9c3f-4e8a-b6d1-2f5a7c9e0b13",
    // Signed in to a claude.ai account on the Anthropic API with attribution enabled, the model request carries the named Project UUID encoded as cc_project in its attribution header.
    shows: (view: Readonly<RunView>): string | undefined =>
      bearing(view, SIGNED_IN_TOKEN).some((request) =>
        request.body.system.includes("cc_project=claude_proj_01AGywKHzK4dLWfJb3YPgiup"),
      )
        ? "the signed-in model request carried the named attribution project"
        : undefined,
  },
  {
    covers: ["CLAUDE_CODE_CUSTOM_HEADERS_HELPER_TTL_MS"],
    since: "2.1.341",
    // Without the TTL override, customHeadersHelper caches headers for five minutes; setting the TTL to 1 ms refreshes them in the background once stale so later model requests carry a new header value.
    setup: {
      plan: ({ results }: Readonly<StepContext>): Step | undefined =>
        results.length === 0
          ? {
              tool: "Write",
              input: {
                file_path: `${CUSTOM_HEADERS_CONFIG_DIR}/settings.json`,
                content: JSON.stringify({ customHeadersHelper: COUNTING_HEADERS_HELPER }),
              },
            }
          : undefined,
    },
    env: `CLAUDE_CONFIG_DIR=${CUSTOM_HEADERS_CONFIG_DIR}\nCLAUDE_CODE_CUSTOM_HEADERS_HELPER_TTL_MS=1`,
    plan: ({ results }: Readonly<StepContext>): Step | undefined =>
      results.length === 0
        ? {
            tool: "Bash",
            input: { command: "echo step; sleep 1", description: "wait past 1 ms TTL" },
          }
        : results.length === 1
          ? { tool: "Bash", input: { command: "echo step", description: "next request" } }
          : undefined,
    shows: (view: Readonly<RunView>): string | undefined => {
      const seen = new Set(
        messages(view)
          .map((request) => request.headers["x-probe-run"])
          .filter((value): value is string => value !== undefined),
      );

      return seen.size > 1 && [...seen].every((value) => value.startsWith("run-"))
        ? "the customHeadersHelper ran again once its headers had expired"
        : undefined;
    },
  },
  {
    covers: ["--allow-account-switch"],
    since: "2.1.341",
    signedIn: true,
    signIn: true,
    firstParty: true,
    exact: true,
    flags: "-p --output-format stream-json --verbose --continue --allow-account-switch",
    features: { tengu_gleaming_frog: true },
    // The setup run starts a conversation with an API key while the rollout flag is enabled, recording `ANTHROPIC_API_KEY` as its owner; continuing as the signed-in claude.ai account succeeds only when `--allow-account-switch` is present.
    setup: { onCaseMock: true, flags: "-p" },
    shows: (view: Readonly<RunView>): string | undefined =>
      view.status === "exit 0" &&
      bearing(view, SIGNED_IN_TOKEN).some((request) => request.messageCount > 1)
        ? "the claude.ai sign-in continued the API-key session with --allow-account-switch"
        : undefined,
  },
];
