/**
 * The relay that carries a request made through Node's http or https client from the page to the host it names. A browser applies its cross-origin rules to every fetch; Node's client has none, so the runner sends such a request to the page server, which makes it from this machine under its own host guard. The address of a relayed request is the relay's prefix, the scheme, the host (with any port) and the path: `/net/https/api.anthropic.com/api/web/domain_info?domain=example.com`.
 */

/** The path under the page's origin that the server relays a Node http or https request from. */
export const NODE_HTTP_PREFIX = "/net";

/** The reply header that carries a redirect's `location` back through the relay: a browser's fetch follows any reply with a `location`, and Node's client must see the redirect itself. */
export const RELAYED_LOCATION = "x-relayed-location";

/** The schemes the relay carries. */
const SCHEMES: ReadonlySet<string> = new Set(["http", "https"]);

/**
 * The address on the page's origin that relays a request for `target`.
 * @param origin - The page's origin, such as `http://127.0.0.1:5173`.
 * @param target - The address the request is for.
 */
export function relayAddressOf(origin: string, target: Readonly<URL>): string {
  return `${origin}${NODE_HTTP_PREFIX}/${target.protocol.slice(0, -1)}/${target.host}${target.pathname}${target.search}`;
}

/**
 * The address a relay request asks for, or undefined when its path is not one: a scheme the relay carries, a host with no user, and a path. The host is not checked against any guard here; the server does that.
 * @param path - The request's path and query on the page server, starting with the relay's prefix.
 */
export function relayTargetOf(path: string): URL | undefined {
  const match = new RegExp(`^${NODE_HTTP_PREFIX}/([a-z]+)/([^/?#]+)(.*)$`, "u").exec(path);
  if (match === null) return undefined;
  const [, scheme = "", host = "", rest = ""] = match;
  if (!SCHEMES.has(scheme) || host.includes("@")) return undefined;
  const target = URL.parse(`${scheme}://${host}${rest.startsWith("/") ? rest : `/${rest}`}`);
  // A host the URL parser rewrites (other case aside) is refused, so the relay reaches exactly the host the address names.
  if (target?.host !== host.toLowerCase()) return undefined;

  return target;
}
