import nodeUrl from "node:url";
import { describe, expect, it } from "vitest";
import * as shim from "./url.ts";

describe("url", () => {
  it("converts file URLs and paths as Node does", () => {
    for (const path of ["/a/b c/d.txt", "/tmp/é/x", "/plain"]) {
      expect(shim.pathToFileURL(path).href).toBe(nodeUrl.pathToFileURL(path).href);
    }
    for (const url of ["file:///a/b%20c/d.txt", "file:///tmp/%C3%A9/x"]) {
      expect(shim.fileURLToPath(url)).toBe(nodeUrl.fileURLToPath(url));
    }
    expect(shim.fileURLToPath(new URL("file:///x/y"))).toBe(nodeUrl.fileURLToPath("file:///x/y"));
  });

  it("converts domain names as Node does", () => {
    expect(shim.domainToASCII("example.com")).toBe(nodeUrl.domainToASCII("example.com"));
    expect(shim.domainToASCII("münchen.de")).toBe(nodeUrl.domainToASCII("münchen.de"));
    expect(shim.domainToASCII("bad host")).toBe("");
    expect(shim.domainToUnicode("xn--mnchen-3ya.de")).toBe("xn--mnchen-3ya.de");
  });

  // Node's own legacy parser is deprecated, so its answers for these addresses are written out here.
  const NONE = {
    protocol: null,
    slashes: null,
    auth: null,
    host: null,
    port: null,
    hostname: null,
  };

  it("parses an absolute address into every part Node's legacy parser gives", () => {
    const parts = {
      protocol: "https:",
      slashes: true,
      auth: "u",
      host: "example.com:8080",
      port: "8080",
      hostname: "example.com",
      hash: "#h",
      search: "?q=1",
      pathname: "/p",
      path: "/p?q=1",
      href: "https://u@example.com:8080/p?q=1#h",
    };

    expect(shim.parse(parts.href)).toEqual({ ...parts, query: "q=1" });
    expect(shim.parse(parts.href, true)).toEqual({ ...parts, query: { q: "1" } });
  });

  it("parses a request's path into its path, query and hash, as Node's legacy parser does", () => {
    expect(shim.parse("/callback?code=abc&state=xyz", true)).toEqual({
      ...NONE,
      hash: null,
      search: "?code=abc&state=xyz",
      query: { code: "abc", state: "xyz" },
      pathname: "/callback",
      path: "/callback?code=abc&state=xyz",
      href: "/callback?code=abc&state=xyz",
    });
    expect(shim.parse("/callback?a=1&a=2#frag", true)).toMatchObject({
      hash: "#frag",
      query: { a: ["1", "2"] },
      pathname: "/callback",
      path: "/callback?a=1&a=2",
    });
    expect(shim.parse("/just/a/path")).toEqual({
      ...NONE,
      hash: null,
      search: null,
      query: null,
      pathname: "/just/a/path",
      path: "/just/a/path",
      href: "/just/a/path",
    });
    expect(shim.parse("/just/a/path", true).query).toEqual({});
  });

  it("formats a string or a URL and resolves relative to a base", () => {
    expect(shim.format("a")).toBe("a");
    expect(shim.format(new URL("https://example.com/x"))).toBe("https://example.com/x");
    expect(shim.resolve("/a/b", "c")).toBe("file:///a/c");
  });

  it("exposes the platform's URL classes", () => {
    expect(shim.URL).toBe(URL);
    expect(shim.URLSearchParams).toBe(URLSearchParams);
    expect(shim.default.URL).toBe(URL);
  });
});
