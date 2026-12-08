import {
  DIRECT_BROWSER_ACCESS_HEADER,
  RELAY_PREFIX,
  relayAddress,
} from "claude-runtime/host/relay.ts";
import {
  MAX_PORT,
  MIN_PORT,
  normalizeRelayUrl,
  type Credential,
} from "claude-runtime/host/scenario.ts";

/** Structured result of testing a credential without loading the Claude Code bundle. */
export interface CredentialTestResult {
  readonly kind: "ok" | "error" | "info";
  readonly summary: string;
  readonly detail?: string;
}

/** Inputs for {@link testCredential}. */
export interface CredentialCheckInput {
  readonly credential: Credential;
  readonly gatewayPort: string;
  readonly origin: string;
  readonly hasRelay: boolean;
  /** Whether the active origin (or custom relay) also serves local `/gw/<port>` gateways; defaults to `hasRelay`. */
  readonly hasGateway?: boolean;
  readonly hasHeldSignIn: boolean;
  /** Optional custom relay origin overriding `origin` and enabling relay-backed checks on static hosts. */
  readonly relayUrl?: string;
  readonly fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
}

const ANTHROPIC_MODELS_URL = "https://api.anthropic.com/v1/models";
const ANTHROPIC_VERSION = "2023-06-01";
const OAUTH_BETA = "oauth-2025-04-20";
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const RADIX_DECIMAL = 10;
const DETAIL_LIMIT = 200;
const CORS_POLICY_PATTERN = /CORS requests are not allowed/iu;
const REDACT_KEY_PATTERN = /sk-ant-[\w-]+/gu;

/** Strips trailing slashes from `origin`. */
function trimOrigin(origin: string): string {
  return origin.replace(/\/+$/u, "");
}

/** Extracts optional `data.length` or `error.message` from a parsed JSON body without exposing raw tokens. */
function parseModelsBody(raw: string): {
  readonly modelCount?: number;
  readonly apiError?: string;
} {
  if (raw.trim() === "") return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return {};
    const data: unknown = Reflect.get(parsed, "data");
    const modelCount = Array.isArray(data) ? data.length : undefined;
    const errorObj: unknown = Reflect.get(parsed, "error");
    const rawMessage: unknown =
      typeof errorObj === "object" && errorObj !== null
        ? Reflect.get(errorObj, "message")
        : Reflect.get(parsed, "message");
    const apiError =
      typeof rawMessage === "string" && rawMessage.trim() !== ""
        ? rawMessage.trim().replace(REDACT_KEY_PATTERN, "[redacted]").slice(0, DETAIL_LIMIT)
        : undefined;

    return {
      ...(modelCount === undefined ? {} : { modelCount }),
      ...(apiError === undefined ? {} : { apiError }),
    };
  } catch {
    return {};
  }
}

/** Formats an HTTP status count summary without repeating secrets. */
function acceptedResult(prefix: string, modelCount: number | undefined): CredentialTestResult {
  if (modelCount === undefined) return { kind: "ok", summary: prefix };

  return {
    kind: "ok",
    summary: `${prefix} (${String(modelCount)} model${modelCount === 1 ? "" : "s"})`,
  };
}

/** Sends a `GET /v1/models` probe and classifies success, org CORS rejection, or HTTP/network errors. */
async function probeModelsEndpoint(
  options: Readonly<{
    url: string;
    headers: Readonly<Record<string, string>>;
    okLabel: string;
    fetchImpl: (input: string, init?: RequestInit) => Promise<Response>;
  }>,
): Promise<CredentialTestResult> {
  let response: Response;
  try {
    response = await options.fetchImpl(options.url, { method: "GET", headers: options.headers });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    return {
      kind: "error",
      summary: "Could not reach endpoint",
      ...(message === "" ? {} : { detail: message.slice(0, DETAIL_LIMIT) }),
    };
  }

  const raw = await response.text().catch(() => "");
  const { modelCount, apiError } = parseModelsBody(raw);

  if (response.ok) {
    return acceptedResult(options.okLabel, modelCount);
  }
  if (
    (response.status === HTTP_UNAUTHORIZED || response.status === HTTP_FORBIDDEN) &&
    CORS_POLICY_PATTERN.test(raw)
  ) {
    return {
      kind: "error",
      summary: "Blocked by Anthropic organisation CORS policy",
      detail:
        "This organisation disallows direct browser CORS requests; use the local page server or a relay.",
    };
  }

  return {
    kind: "error",
    summary: `HTTP ${String(response.status)}`,
    ...(apiError === undefined ? {} : { detail: apiError }),
  };
}

/**
 * Tests the currently configured credential or gateway without downloading or evaluating the Claude Code bundle.
 */
export async function testCredential(
  input: Readonly<CredentialCheckInput>,
): Promise<CredentialTestResult> {
  const { credential, gatewayPort, origin, hasRelay, hasHeldSignIn, relayUrl = "" } = input;
  const trimmedRelay = relayUrl.trim();
  const cleanRelay = trimmedRelay === "" ? null : normalizeRelayUrl(trimmedRelay);
  if (trimmedRelay !== "" && cleanRelay === null) {
    return { kind: "error", summary: "Relay URL must be a valid http(s) URL" };
  }
  const doFetch =
    input.fetchImpl ?? (async (target: string, init?: RequestInit) => fetch(target, init));
  const cleanOrigin = cleanRelay ?? trimOrigin(origin);
  const effectiveHasRelay = hasRelay || cleanRelay !== null;
  const effectiveHasGateway = (input.hasGateway ?? hasRelay) || cleanRelay !== null;

  if (credential.kind === "signIn") {
    if (hasHeldSignIn) {
      return { kind: "ok", summary: "Sign-in credentials held in this tab" };
    }
    if (!effectiveHasRelay) {
      return {
        kind: "error",
        summary: "In-browser /login requires a relay server",
        detail: "Anthropic's OAuth endpoints disallow cross-origin requests from static hosting.",
      };
    }
    if (!effectiveHasGateway) {
      return {
        kind: "info",
        summary: "Ready for /login in Terminal mode",
        detail:
          "Paste the sign-in code when prompted; loopback callbacks require the local page server.",
      };
    }

    return { kind: "info", summary: "Ready for /login in Terminal mode" };
  }

  if (credential.kind === "gateway") {
    const trimmedPort = gatewayPort.trim();
    const parsedPort = Number.parseInt(trimmedPort, RADIX_DECIMAL);
    if (!/^\d+$/u.test(trimmedPort) || parsedPort < MIN_PORT || parsedPort > MAX_PORT) {
      return {
        kind: "error",
        summary: `Gateway port must be between ${String(MIN_PORT)} and ${String(MAX_PORT)}`,
      };
    }
    if (!effectiveHasGateway) {
      return { kind: "error", summary: "Loopback gateway requires the local page server" };
    }

    return probeModelsEndpoint({
      url: `${cleanOrigin}/gw/${String(parsedPort)}/v1/models`,
      headers: { "anthropic-version": ANTHROPIC_VERSION },
      okLabel: "Gateway reachable",
      fetchImpl: doFetch,
    });
  }

  const secret = credential.value.trim();
  if (secret === "") {
    return { kind: "error", summary: "Enter a credential first" };
  }

  const url = effectiveHasRelay
    ? (relayAddress(`${cleanOrigin}${RELAY_PREFIX}`, ANTHROPIC_MODELS_URL) ?? ANTHROPIC_MODELS_URL)
    : ANTHROPIC_MODELS_URL;

  const headers: Record<string, string> = {
    "anthropic-version": ANTHROPIC_VERSION,
    ...(effectiveHasRelay ? {} : { [DIRECT_BROWSER_ACCESS_HEADER]: "true" }),
  };
  if (credential.kind === "apiKey") {
    headers["x-api-key"] = secret;
  } else if (credential.kind === "oauthToken") {
    headers["Authorization"] = `Bearer ${secret}`;
    headers["anthropic-beta"] = OAUTH_BETA;
  } else {
    headers["Authorization"] = `Bearer ${secret}`;
  }

  return probeModelsEndpoint({
    url,
    headers,
    okLabel: "Credential accepted",
    fetchImpl: doFetch,
  });
}
