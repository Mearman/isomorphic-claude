import {
  isAnthropicTarget,
  isRelayUrl,
  RELAY_HEADER,
  RELAY_MODE_REMOTE,
  RELAY_PREFIX,
  RELAY_REDIRECT,
  RELAYED_LOCATION,
  relayedLocation,
  relayTarget,
  originOf,
  type RelayTarget,
} from "claude-runtime/host/relay.ts";
import { ISOLATION_HEADERS, isIsolationHeader } from "../server/isolation.ts";

const FORBIDDEN = 403;
const NOT_FOUND = 404;
const BAD_GATEWAY = 502;
const HTTP_NO_CONTENT = 204;
const HTTP_RESET_CONTENT = 205;
const HTTP_NOT_MODIFIED = 304;
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([
  HTTP_NO_CONTENT,
  HTTP_RESET_CONTENT,
  HTTP_NOT_MODIFIED,
]);

const DROPPED_EXACT_HEADERS: ReadonlySet<string> = new Set([
  "origin",
  "referer",
  "cookie",
  "host",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  "te",
  "trailer",
  "cdn-loop",
  "true-client-ip",
  "x-real-ip",
  "content-length",
  RELAY_REDIRECT,
]);

const DROPPED_HEADER_PREFIXES = ["sec-", "x-forwarded-", "cf-", "proxy-"] as const;

/** Refusal message returned by the hosted Cloudflare Pages relay for disallowed or non-same-origin requests. */
export const CLOUDFLARE_RELAY_REFUSAL = `refused: ${RELAY_PREFIX}/https/<anthropic-host> accepts only same-origin browser requests to Anthropic hosts over HTTPS`;

/** Structural view of Cloudflare Pages' `ASSETS` binding passed in `env`. */
export interface PagesAssetsBinding {
  readonly fetch: (request: Request) => Promise<Response>;
}

/** Cloudflare Pages worker environment bindings. */
export interface RelayWorkerEnv {
  readonly ASSETS?: PagesAssetsBinding;
}

/** Optional overrides used when testing the Cloudflare Pages relay worker. */
export interface RelayWorkerOptions {
  /** Custom `fetch` implementation used for outbound upstream requests. */
  readonly fetchImpl?: typeof fetch;
}

/** Attaches cross-origin isolation and remote relay capability headers without mutating an existing response. */
function withWorkerHeaders(headersInit?: HeadersInit): Headers {
  const headers = new Headers(headersInit);
  for (const [name, value] of Object.entries(ISOLATION_HEADERS)) headers.set(name, value);
  headers.set(RELAY_HEADER, RELAY_MODE_REMOTE);

  return headers;
}

/** Builds a plain-text worker response carrying the page's isolation and remote relay headers. */
function textResponse(status: number, body: string): Response {
  const headers = withWorkerHeaders({ "content-type": "text/plain; charset=utf-8" });

  return new Response(body, { status, headers });
}

/** Returns whether an outgoing request header should be stripped before contacting Anthropic. */
function isDroppedRequestHeader(name: string): boolean {
  const lower = name.toLowerCase();

  return (
    DROPPED_EXACT_HEADERS.has(lower) ||
    DROPPED_HEADER_PREFIXES.some((prefix) => lower.startsWith(prefix))
  );
}

/**
 * Checks whether a `/relay` request originated from the deployed page's own origin: any provided `Origin` or `Sec-Fetch-Site` must name the same origin, and at least one of those browser signals must attest same-origin (blocking third-party origins and unauthenticated headerless scraping).
 */
export function isSameOriginPageRequest(request: Readonly<Request>): boolean {
  const requestOrigin = new URL(request.url).origin;
  const originHeader = request.headers.get("origin");
  if (originHeader !== null) {
    let parsedOrigin: string;
    try {
      parsedOrigin = new URL(originHeader).origin;
    } catch {
      return false;
    }
    if (parsedOrigin !== requestOrigin) return false;
  }

  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite !== null && fetchSite !== "same-origin") return false;

  return fetchSite === "same-origin" || originHeader !== null;
}

/** Copies allowed request headers for forwarding to the upstream Anthropic host. */
function forwardRequestHeaders(incoming: Readonly<Headers>): Headers {
  const outgoing = new Headers();
  incoming.forEach((value, name) => {
    if (!isDroppedRequestHeader(name)) outgoing.append(name, value);
  });

  return outgoing;
}

/** Builds sanitized response headers, dropping cookies and rewriting redirects to stay on `/relay`. */
function relayResponseHeaders(
  incoming: Readonly<Headers>,
  target: Readonly<RelayTarget>,
  manualRedirect: boolean,
): Headers {
  const headers = new Headers();
  incoming.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (
      isIsolationHeader(lower) ||
      lower === RELAY_HEADER ||
      lower === "set-cookie" ||
      lower === "location" ||
      lower === RELAYED_LOCATION
    ) {
      return;
    }
    headers.append(name, value);
  });

  const rawLocation = incoming.get("location");
  if (rawLocation !== null) {
    if (manualRedirect) headers.set(RELAYED_LOCATION, rawLocation);
    else headers.set("location", relayedLocation(rawLocation, target));
  }

  return withWorkerHeaders(headers);
}

/** Handles one `/relay/https/<anthropic-host><path>` request with streaming unbuffered body passthrough. */
export async function handleCloudflareRelay(
  request: Readonly<Request>,
  options: Readonly<RelayWorkerOptions> = {},
): Promise<Response> {
  const url = new URL(request.url);
  const target = relayTarget(`${url.pathname}${url.search}`);
  if (target === undefined || !isSameOriginPageRequest(request) || !isAnthropicTarget(target)) {
    return textResponse(FORBIDDEN, CLOUDFLARE_RELAY_REFUSAL);
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const upstreamUrl = `${originOf(target)}${target.path}`;
  const manualRedirect = request.headers.get(RELAY_REDIRECT) === "manual";
  const headers = forwardRequestHeaders(request.headers);
  const hasBody = request.method !== "GET" && request.method !== "HEAD" && request.body !== null;

  let upstream: Response;
  try {
    upstream = await fetchImpl(upstreamUrl, {
      method: request.method,
      headers,
      redirect: "manual",
      ...(hasBody ? { body: request.body } : {}),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    return textResponse(BAD_GATEWAY, `${target.host} unreachable: ${message}`);
  }

  const responseHeaders = relayResponseHeaders(upstream.headers, target, manualRedirect);
  const body = NULL_BODY_STATUSES.has(upstream.status) ? null : upstream.body;

  return new Response(body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders,
  });
}

/** Routes `/relay` requests through {@link handleCloudflareRelay} and delegates other requests to Pages `ASSETS`. */
export async function handleWorkerRequest({
  request,
  env,
  fetchImpl,
}: Readonly<{
  request: Readonly<Request>;
  env?: Readonly<RelayWorkerEnv>;
  fetchImpl?: typeof fetch;
}>): Promise<Response> {
  const url = new URL(request.url);
  if (isRelayUrl(url.pathname)) {
    return handleCloudflareRelay(request, fetchImpl === undefined ? {} : { fetchImpl });
  }
  if (env?.ASSETS !== undefined) {
    return env.ASSETS.fetch(request);
  }

  return textResponse(NOT_FOUND, "not found");
}

export default {
  fetch: async (request: Request, env: RelayWorkerEnv): Promise<Response> =>
    handleWorkerRequest({ request, env }),
};
