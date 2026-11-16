/**
 * Node's `url` for the browser, over the platform's WHATWG `URL`. The legacy `parse`, `format` and `resolve` return only what the CLI reads.
 */

/** The fields `parse` returns for an absolute URL. */
export interface ParsedUrl {
  protocol: string;
  host: string;
  hostname: string;
  port: string;
  pathname: string;
  search: string;
  hash: string;
  href: string;
}

/** The path of a `file:` URL, percent-decoded. */
export const fileURLToPath = (url: string | URL): string =>
  decodeURIComponent((typeof url === "string" ? new URL(url) : url).pathname);

/** The `file:` URL of `path`. */
export const pathToFileURL = (path: string): URL => new URL(`file://${encodeURI(path)}`);

/** The parts of an absolute URL, or just `{ pathname }` for text that is not one. */
export const parse = (text: string): ParsedUrl | { pathname: string } => {
  try {
    const url = new URL(text);

    return {
      protocol: url.protocol,
      host: url.host,
      hostname: url.hostname,
      port: url.port,
      pathname: url.pathname,
      search: url.search,
      hash: url.hash,
      href: url.href,
    };
  } catch {
    return { pathname: text };
  }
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
