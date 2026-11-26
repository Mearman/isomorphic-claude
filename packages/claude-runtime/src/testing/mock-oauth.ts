/**
 * The OAuth parts of the mock: the token endpoint a sign-in or a federation exchange asks for a token, and an authorisation server for the mock's MCP server, with the 401 that sends a client to it.
 */
import type { IncomingMessage, ServerResponse } from "node:http";

/** The path of the OAuth token endpoint. */
export const OAUTH_TOKEN_PATH = "/v1/oauth/token";

/** The refresh token the mock's token endpoint hands out beside its access token. */
export const MOCK_REFRESH_TOKEN = "mock-refresh-token";

/** How long the mock's tokens last, in seconds. */
export const TOKEN_LIFETIME_S = 3600;

/** What the mock's MCP server needs a request to carry once its sign-in is done. */
export interface McpOAuth {
  readonly accessToken: string;
}

/** Where the mock's authorisation server for its MCP server takes its requests: `<prefix>/register`, `<prefix>/authorize` and `<prefix>/token`. */
export const MCP_OAUTH_PREFIX = "/mcp-oauth";

/** The code the mock's authorisation endpoint hands back. */
const MCP_OAUTH_CODE = "mock-authorisation-code";

/** The client id the mock's registration endpoint hands out. */
const MCP_OAUTH_CLIENT = "mock-registered-client";

/** The status of a request that has to sign in first. */
const UNAUTHORISED = 401;

/** The status of a redirect. */
const FOUND = 302;

/** The status of a registration that made a client. */
const CREATED = 201;

/** The loopback address the mock listens on, which a request without a host is taken to have reached. */
const LOOPBACK = "127.0.0.1";

/** The header that lets a page read the mock's replies. */
const CORS = { "access-control-allow-origin": "*" };

/** The status of a reply that answers. */
const OK = 200;

/** Answers with a JSON body. */
function sendJson(response: ServerResponse, body: object, status = OK): void {
  response.writeHead(status, { "content-type": "application/json", ...CORS });
  response.end(JSON.stringify(body));
}

/** The JSON in `raw`, or undefined when it does not parse. */
function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/** What a token endpoint that accepts a grant answers: the access token, a refresh token, an hour's lifetime and the scopes asked for. */
export function tokenReply(accessToken: string, scope: string): object {
  return {
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: TOKEN_LIFETIME_S,
    refresh_token: MOCK_REFRESH_TOKEN,
    scope,
  };
}

/** The fields of a token request's body: a JSON object's string fields, or a form's. */
export function formOf(raw: string): Record<string, string> {
  const parsed = safeJson(raw);
  if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
    return Object.fromEntries(
      Object.entries(parsed).flatMap(([name, value]) =>
        typeof value === "string" ? [[name, value]] : [],
      ),
    );
  }

  return Object.fromEntries(new URLSearchParams(raw));
}

/** One request the mock's authorisation server for its MCP server may answer. */
interface McpOAuthRequest {
  readonly url: string;
  readonly raw: string;
  readonly oauth: McpOAuth;
  /** The path the guarded MCP server answers at. */
  readonly mcpPath: string;
}

/**
 * Answers what an OAuth-guarded MCP server and its authorisation server answer, and returns whether it did: `/mcp` without the access token gets 401 and a pointer to the protected-resource metadata; the two metadata documents; a client registration; the authorisation endpoint, which redirects to the request's `redirect_uri` with a code and the request's `state`, as an authorisation server does once the person has signed in; and the token endpoint, which answers any grant with the access token. Every address is on the mock's own origin, as the request's `host` names it.
 */
export function serveMcpOAuth(
  request: IncomingMessage,
  response: ServerResponse,
  { url, raw, oauth, mcpPath }: Readonly<McpOAuthRequest>,
): boolean {
  const origin = `http://${request.headers.host ?? LOOPBACK}`;
  const path = url.split("?")[0] ?? "";
  if (path === mcpPath) {
    if (request.headers.authorization === `Bearer ${oauth.accessToken}`) return false;
    response.writeHead(UNAUTHORISED, {
      "content-type": "application/json",
      "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource${mcpPath}"`,
      "access-control-expose-headers": "www-authenticate",
      ...CORS,
    });
    response.end(JSON.stringify({ error: "unauthorized" }));

    return true;
  }
  if (path.startsWith("/.well-known/oauth-protected-resource")) {
    sendJson(response, { resource: `${origin}${mcpPath}`, authorization_servers: [origin] });

    return true;
  }
  if (path === "/.well-known/oauth-authorization-server") {
    sendJson(response, {
      issuer: origin,
      authorization_endpoint: `${origin}${MCP_OAUTH_PREFIX}/authorize`,
      token_endpoint: `${origin}${MCP_OAUTH_PREFIX}/token`,
      registration_endpoint: `${origin}${MCP_OAUTH_PREFIX}/register`,
      response_types_supported: ["code"],
      code_challenge_methods_supported: ["S256"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none"],
    });

    return true;
  }
  if (path === `${MCP_OAUTH_PREFIX}/register`) {
    const asked = safeJson(raw);
    sendJson(
      response,
      {
        ...(typeof asked === "object" && asked !== null ? asked : {}),
        client_id: MCP_OAUTH_CLIENT,
      },
      CREATED,
    );

    return true;
  }
  if (path === `${MCP_OAUTH_PREFIX}/authorize`) {
    const asked = new URL(url, origin).searchParams;
    const back = new URL(asked.get("redirect_uri") ?? origin);
    back.searchParams.set("code", MCP_OAUTH_CODE);
    back.searchParams.set("state", asked.get("state") ?? "");
    response.writeHead(FOUND, { location: back.href, ...CORS });
    response.end();

    return true;
  }
  if (path === `${MCP_OAUTH_PREFIX}/token`) {
    sendJson(response, tokenReply(oauth.accessToken, ""));

    return true;
  }

  return false;
}
