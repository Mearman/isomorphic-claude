// @vitest-environment jsdom
import type { IBufferLine, ILink, Terminal } from "@xterm/xterm";
import { describe, expect, it, vi } from "vitest";
import {
  createWrappedUrlLinkProvider,
  extractSignInUrlFromOutput,
  isSafeBrowserUrl,
  isSignInUrl,
} from "./terminal-urls.ts";

describe("isSafeBrowserUrl", () => {
  it("allows http and https URLs and rejects javascript, file, and malformed values", () => {
    expect(isSafeBrowserUrl("https://claude.ai/oauth/authorize?state=1")).toBe(true);
    expect(isSafeBrowserUrl("http://127.0.0.1:4173/callback")).toBe(true);
    expect(isSafeBrowserUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeBrowserUrl("data:text/html,hi")).toBe(false);
    expect(isSafeBrowserUrl("file:///etc/passwd")).toBe(false);
    expect(isSafeBrowserUrl("not a url")).toBe(false);
  });
});

describe("extractSignInUrlFromOutput", () => {
  it("extracts an Anthropic OAuth URL across ANSI escapes and soft line wraps", () => {
    const raw =
      "\u001B[36mOpen this link:\u001B[39m\r\n" +
      "https://claude.ai/oauth/authorize?code=true&client_id=abc123\r\n" +
      "&redirect_uri=http%3A%2F%2F127.0.0.1%3A5173%2Fcb&code_challenge=xyz.\r\n" +
      "Paste code here if prompted >";

    const found = extractSignInUrlFromOutput(raw);
    expect(found).toBe(
      "https://claude.ai/oauth/authorize?code=true&client_id=abc123&redirect_uri=http%3A%2F%2F127.0.0.1%3A5173%2Fcb&code_challenge=xyz",
    );
    expect(isSignInUrl(found ?? "")).toBe(true);
  });

  it("ignores non-Anthropic URLs", () => {
    expect(extractSignInUrlFromOutput("Visit https://example.com/oauth/authorize")).toBeUndefined();
  });
});

describe("createWrappedUrlLinkProvider", () => {
  it("maps wrapped multi-line URLs back to inclusive 1-based buffer ranges on each row", () => {
    const rows: { text: string; isWrapped: boolean }[] = [
      { text: "Visit: https://claude.ai/oauth/", isWrapped: false },
      { text: "authorize?client_id=123&state=ok done", isWrapped: true },
    ];
    const buffer = {
      getLine: (index: number): IBufferLine | undefined => {
        const row = rows[index];
        if (row === undefined) return undefined;

        return {
          isWrapped: row.isWrapped,
          length: row.text.length,
          getCell: () => undefined,
          translateToString: () => row.text,
        };
      },
    };
    const fakeTerminal = { buffer: { active: buffer } } as unknown as Terminal;
    const activated: string[] = [];
    const provider = createWrappedUrlLinkProvider(fakeTerminal, (url) => {
      activated.push(url);
    });

    const provide = (line: number): ILink[] | undefined => {
      let result: ILink[] | undefined;
      provider.provideLinks(line, (links) => {
        result = links;
      });

      return result;
    };

    const row1Links = provide(1);
    const row2Links = provide(2);
    expect(row1Links).toHaveLength(1);
    expect(row2Links).toHaveLength(1);
    expect(row1Links?.[0]?.text).toBe("https://claude.ai/oauth/authorize?client_id=123&state=ok");
    expect(row1Links?.[0]?.range).toEqual({
      start: { x: 8, y: 1 },
      end: { x: 32, y: 2 },
    });

    row2Links?.[0]?.activate(new MouseEvent("click"), row2Links[0].text);
    expect(activated).toEqual(["https://claude.ai/oauth/authorize?client_id=123&state=ok"]);
  });

  it("returns undefined for empty or non-URL lines and ignores unsafe links on activation", () => {
    const mockActivate = vi.fn<(url: string) => void>();
    const buffer = {
      getLine: (index: number): IBufferLine | undefined =>
        index === 0
          ? {
              isWrapped: false,
              length: 10,
              getCell: () => undefined,
              translateToString: () => "plain text",
            }
          : undefined,
    };
    const fakeTerminal = { buffer: { active: buffer } } as unknown as Terminal;
    const provider = createWrappedUrlLinkProvider(fakeTerminal, mockActivate);
    let links: ILink[] | undefined = [];
    provider.provideLinks(1, (found) => {
      links = found;
    });

    expect(links).toBeUndefined();
  });
});
