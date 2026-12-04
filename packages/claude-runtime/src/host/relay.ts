/**
 * The page server's host relay, as the page and the server both see it: a request the CLI makes to another origin is sent to `/relay/<scheme>/<authority><path>` on the page's own origin, and the server decides by its own policy whether to carry it there. The page relays every such request; what reaches a host is the server's choice alone, so a page cannot widen it.
 */

/** The path under the page's origin at which the server relays to other hosts. */
export const RELAY_PREFIX = "/relay";

/** The response header the local page server sets to `"1"` on its own responses so the page can tell at load time whether the host relay and loopback gateway are available without making a request that returns a 4xx status. */
export const RELAY_HEADER = "x-claude-relay";

/** The header Anthropic's API requires on direct cross-origin browser requests before it returns CORS headers. */
export const DIRECT_BROWSER_ACCESS_HEADER = "anthropic-dangerous-direct-browser-access";

/** The request header with which a client asks the relay for a redirect as a reply of its own: given `manual`, the relay sends a redirect's location back in `RELAYED_LOCATION` and no `location`, so the browser's fetch hands the redirect over unfollowed, as Node's http client must see it. */
export const RELAY_REDIRECT = "x-relay-redirect";

/** The reply header that carries a redirect's location, as the upstream sent it, when the request asked for `RELAY_REDIRECT: manual`. */
export const RELAYED_LOCATION = "x-relayed-location";

/** The schemes the relay carries. */
export const RELAY_SCHEMES = ["http", "https"] as const;

/** A scheme the relay carries. */
export type RelayScheme = (typeof RELAY_SCHEMES)[number];

/** The domains whose hosts are Anthropic's, each standing for itself and every name under it: the services Claude Code calls for its model, its sign-in and its account. */
export const ANTHROPIC_DOMAINS: readonly string[] = ["anthropic.com", "claude.ai", "claude.com"];

/** The names of this machine's loopback interface, as an address's hostname spells them. */
export const LOOPBACK_HOSTS: readonly string[] = ["127.0.0.1", "localhost", "[::1]"];

/** Whether `host` is `domain` itself or a name under it, compared without regard to case. */
export function isUnder(host: string, domain: string): boolean {
  const name = host.toLowerCase();
  const suffix = domain.toLowerCase();

  return name === suffix || name.endsWith(`.${suffix}`);
}

/** Whether `host` (an address's hostname, without a port) is one of Anthropic's. */
export function isAnthropicHost(host: string): boolean {
  return ANTHROPIC_DOMAINS.some((domain) => isUnder(host, domain));
}

/** Whether `host` (an address's hostname, without a port) names this machine's loopback interface. */
export function isLoopbackName(host: string): boolean {
  return LOOPBACK_HOSTS.includes(host.toLowerCase()) || /^127(?:\.\d{1,3}){3}$/u.test(host);
}

/**
 * The address on the page's relay that stands for `asked`, or undefined when the relay does not carry it: an `http` or `https` address on any origin other than the page's own.
 * @param relay - The relay's base on the page's origin, such as `http://127.0.0.1:18795/relay`.
 * @param asked - The address the process asks for.
 */
export function relayAddress(relay: string, asked: string): string | undefined {
  let url: URL;
  try {
    url = new URL(asked);
  } catch {
    return undefined;
  }
  const scheme = url.protocol.slice(0, -1);
  if (!RELAY_SCHEMES.some((carried) => carried === scheme)) return undefined;
  if (url.origin === new URL(relay).origin) return undefined;

  return `${relay}/${scheme}/${url.host}${url.pathname}${url.search}`;
}
