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

  it("parses an absolute URL into its parts and anything else into a pathname", () => {
    expect(shim.parse("https://u@example.com:8080/p?q=1#h")).toEqual({
      protocol: "https:",
      host: "example.com:8080",
      hostname: "example.com",
      port: "8080",
      pathname: "/p",
      search: "?q=1",
      hash: "#h",
      href: "https://u@example.com:8080/p?q=1#h",
    });
    expect(shim.parse("/just/a/path")).toEqual({ pathname: "/just/a/path" });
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
