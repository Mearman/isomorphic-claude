/**
 * Node's `url` for the browser, over the platform's WHATWG `URL`. The legacy `parse` returns every part Node's does; `format` and `resolve` return only what the CLI reads.
 */

/** The path of a `file:` URL, percent-decoded. */
export const fileURLToPath = (url: string | URL): string =>
  decodeURIComponent((typeof url === "string" ? new URL(url) : url).pathname);

/** The `file:` URL of `path`. */
export const pathToFileURL = (path: string): URL => new URL(`file://${encodeURI(path)}`);

/** What Node's legacy `url.parse` returns: each part of the address, null where the text has none. */
export interface ParsedUrl {
  protocol: string | null;
  slashes: boolean | null;
  auth: string | null;
  host: string | null;
  port: string | null;
  hostname: string | null;
  hash: string | null;
  search: string | null;
  /** The query without its `?`, or with `parseQueryString` its fields by name. */
  query: string | Record<string, string | string[]> | null;
  pathname: string | null;
  path: string | null;
  href: string;
}

/** The fields of a query, by name: a name given more than once has its values in order. */
function queryFields(search: string): Record<string, string | string[]> {
  const fields: Record<string, string | string[]> = {};
  for (const [name, value] of new URLSearchParams(search)) {
    const earlier = fields[name];
    fields[name] =
      earlier === undefined
        ? value
        : [...(typeof earlier === "string" ? [earlier] : earlier), value];
  }

  return fields;
}

/** The query `parse` reports for `search` (with its `?`, or null when there is none). */
function queryOf(search: string | null, parseQueryString: boolean): ParsedUrl["query"] {
  if (parseQueryString) return queryFields(search ?? "");

  return search === null ? null : search.slice(1);
}

/** The path, search and hash of text that is not an absolute address, as Node's legacy parser splits them. */
function relativeParts(text: string): Pick<ParsedUrl, "hash" | "search" | "pathname"> {
  const hashAt = text.indexOf("#");
  const beforeHash = hashAt === -1 ? text : text.slice(0, hashAt);
  const searchAt = beforeHash.indexOf("?");
  const pathname = searchAt === -1 ? beforeHash : beforeHash.slice(0, searchAt);

  return {
    hash: hashAt === -1 ? null : text.slice(hashAt),
    search: searchAt === -1 ? null : beforeHash.slice(searchAt),
    pathname: pathname === "" ? null : pathname,
  };
}

/** The address `text` is, when it is an absolute one. */
function absolute(text: string): URL | undefined {
  try {
    return new URL(text);
  } catch {
    return undefined;
  }
}

/**
 * Node's legacy `url.parse`: the parts of an absolute address, or of a path with its query and hash (a request's `url`, say), with null for each part the text lacks. With `parseQueryString` the query is its fields by name.
 */
export const parse = (text: string, parseQueryString = false): ParsedUrl => {
  const url = absolute(text);
  if (url === undefined) {
    const parts = relativeParts(text);

    return {
      protocol: null,
      slashes: null,
      auth: null,
      host: null,
      port: null,
      hostname: null,
      ...parts,
      query: queryOf(parts.search, parseQueryString),
      path:
        parts.pathname === null && parts.search === null
          ? null
          : `${parts.pathname ?? ""}${parts.search ?? ""}`,
      href: text,
    };
  }
  const search = url.search === "" ? null : url.search;

  return {
    protocol: url.protocol,
    slashes: text.slice(url.protocol.length).startsWith("//") ? true : null,
    auth:
      url.username === ""
        ? null
        : decodeURIComponent(
            url.password === "" ? url.username : `${url.username}:${url.password}`,
          ),
    host: url.host,
    port: url.port === "" ? null : url.port,
    hostname: url.hostname,
    hash: url.hash === "" ? null : url.hash,
    search,
    query: queryOf(search, parseQueryString),
    pathname: url.pathname,
    path: `${url.pathname}${url.search}`,
    href: url.href,
  };
};

/** A URL as text: a string as it is, otherwise its `href`. */
export const format = (url: string | URL): string => (typeof url === "string" ? url : url.href);

/** The ASCII form of a domain name, or "" when it is not valid. */
export const domainToASCII = (domain: string): string => {
  try {
    return new URL(`http://${domain}`).hostname;
  } catch {
    return "";
  }
};

/** A domain name unchanged: the shim does not convert punycode back. */
export const domainToUnicode = (domain: string): string => domain;

/** `to` resolved against `from`, which is itself resolved against the root of the file system. */
export const resolve = (from: string, to: string): string =>
  new URL(to, new URL(from, "file:///")).href;

const PlatformUrl = globalThis.URL;
const PlatformUrlSearchParams = globalThis.URLSearchParams;

export { PlatformUrl as URL, PlatformUrlSearchParams as URLSearchParams };

export default {
  domainToASCII,
  domainToUnicode,
  fileURLToPath,
  pathToFileURL,
  parse,
  format,
  resolve,
  URL: PlatformUrl,
  URLSearchParams: PlatformUrlSearchParams,
};
