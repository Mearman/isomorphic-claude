/**
 * What the mock answers for the Anthropic API's paths besides the model's that Claude Code asks on a first-party run: its feature flags, its account checks and WebFetch's domain check.
 */

/** The path of the Anthropic API that WebFetch asks whether a domain may be fetched. */
const DOMAIN_INFO_PATH = "/api/web/domain_info";

/** The path under which Claude Code downloads its feature flags, followed by its client key. */
const FEATURE_FLAGS_PREFIX = "/api/eval/";

/** The account the mock's profile names. */
export const MOCK_ACCOUNT_UUID = "00000000-0000-4000-8000-00000000a11c";

/** The organisation the mock's profile names. */
export const MOCK_ORGANIZATION_UUID = "00000000-0000-4000-8000-00000000026a";

/** Paths of the Anthropic API that Claude Code asks on a first-party run, with the answer that says no restriction applies; an empty object is not one, and Claude Code asks again several times before it gives up. */
const ACCOUNT_ANSWERS: Readonly<Record<string, object>> = {
  "/api/claude_code/policy_limits": { restrictions: {} },
  "/api/claude_code/organizations/metrics_enabled": { metrics_logging_enabled: false },
  // A signed-in claude.ai account's profile and roles, which `claude auth login` reads once it has a token.
  "/api/oauth/profile": {
    account: {
      uuid: MOCK_ACCOUNT_UUID,
      email: "probe@example.com",
      email_address: "probe@example.com",
      full_name: "Probe Account",
      display_name: "Probe",
      created_at: "2026-01-01T00:00:00Z",
      has_claude_max: false,
      has_claude_pro: true,
    },
    organization: {
      uuid: MOCK_ORGANIZATION_UUID,
      name: "Probe Organisation",
      organization_type: "claude_pro",
      billing_type: "stripe_subscription",
      rate_limit_tier: "default_claude_ai",
      has_extra_usage_enabled: false,
    },
  },
  "/api/oauth/claude_cli/roles": {
    organization_role: "admin",
    workspace_role: null,
    organization_name: "Probe Organisation",
  },
};

/**
 * The JSON body the mock answers a request for `url` with, or undefined when `url` is none of these paths.
 * @param url - The request's path and query.
 * @param features - The feature flags to serve, by name with the value each takes; without them the flag download gets no answer here.
 */
export function serviceAnswer(
  url: string,
  features: Readonly<Record<string, unknown>> | undefined,
): object | undefined {
  const path = url.split("?")[0] ?? url;
  if (features !== undefined && path.startsWith(FEATURE_FLAGS_PREFIX)) {
    return {
      features: Object.fromEntries(
        Object.entries(features).map(([name, value]) => [name, { defaultValue: value }]),
      ),
    };
  }
  // WebFetch asks whether a domain may be fetched before it fetches it; the mock allows every domain.
  if (path === DOMAIN_INFO_PATH) {
    return {
      domain: new URL(url, "http://mock.invalid").searchParams.get("domain"),
      can_fetch: true,
    };
  }

  return ACCOUNT_ANSWERS[path];
}
