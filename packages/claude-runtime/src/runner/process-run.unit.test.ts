import { afterEach, describe, expect, it } from "vitest";
import type { TerminalInput } from "../host/protocol.ts";
import { connectInput, nodeHttpFetch, relayedFetch } from "./process-run.ts";

const RELAY = "http://127.0.0.1:5173/relay";

/** A `fetch` that records the address and method of each request it is asked to make. */
function recording(): { readonly made: string[]; readonly fetcher: typeof fetch } {
  const made: string[] = [];

  return {
    made,
    fetcher: async (input, init) => {
      const request = new Request(input, init);
      made.push(`${request.method} ${request.url}`);

      return Promise.resolve(new Response());
    },
  };
}

describe("relayedFetch", () => {
  it("refuses a request that names a proxy instead of sending it around the proxy", async () => {
    const { made, fetcher } = recording();
    const fetching = relayedFetch(fetcher, RELAY);
    await expect(
      fetching("https://example.test/x", { proxy: "http://127.0.0.1:9" } as RequestInit),
    ).rejects.toThrow(/cannot connect to the proxy http:\/\/127\.0\.0\.1:9/u);
    expect(made).toEqual([]);
  });

  it("asks the relay for an address on another origin, however the address is given, keeping the method", async () => {
    const { made, fetcher } = recording();
    const fetching = relayedFetch(fetcher, RELAY);
    const asked = "https://api.anthropic.com/api/hello?x=1";

    await fetching(asked, { method: "HEAD" });
    await fetching(new URL(asked));
    await fetching(new Request(asked, { method: "POST", body: "x" }));

    expect(made).toEqual([
      `HEAD ${RELAY}/https/api.anthropic.com/api/hello?x=1`,
      `GET ${RELAY}/https/api.anthropic.com/api/hello?x=1`,
      `POST ${RELAY}/https/api.anthropic.com/api/hello?x=1`,
    ]);
  });

  it("keeps the port and the scheme of a loopback address", async () => {
    const { made, fetcher } = recording();

    await relayedFetch(fetcher, RELAY)("http://127.0.0.1:41234/mcp");

    expect(made).toEqual([`GET ${RELAY}/http/127.0.0.1:41234/mcp`]);
  });

  it("passes the page's own origin and every address that is not http or https on unchanged", async () => {
    const { made, fetcher } = recording();
    const fetching = relayedFetch(fetcher, RELAY);

    await fetching("http://127.0.0.1:5173/gw/18081/v1/messages");
    await fetching("data:text/plain,hi");

    expect(made).toEqual([
      "GET http://127.0.0.1:5173/gw/18081/v1/messages",
      "GET data:text/plain,hi",
    ]);
  });
});

describe("nodeHttpFetch", () => {
  it("asks the relay for a redirect as a reply of its own, keeping the request's headers", async () => {
    const seen: Headers[] = [];
    const fetching = nodeHttpFetch(async (input, init) => {
      seen.push(new Request(input, init).headers);

      return Promise.resolve(new Response("ok"));
    });

    await fetching("https://api.anthropic.com/v1/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });

    expect(seen[0]?.get("x-relay-redirect")).toBe("manual");
    expect(seen[0]?.get("content-type")).toBe("application/json");
  });

  it("puts back the location of a redirect the relay carried in its own header", async () => {
    const fetching = nodeHttpFetch(async () =>
      Promise.resolve(
        new Response(null, { status: 302, headers: { "x-relayed-location": "/elsewhere" } }),
      ),
    );

    const reply = await fetching("https://example.test/from");

    expect(reply.status).toBe(302);
    expect(reply.headers.get("location")).toBe("/elsewhere");
    expect(reply.headers.has("x-relayed-location")).toBe(false);
  });
});

describe("connectInput", () => {
  afterEach(() => {
    globalThis.__STDIN_PUSH = undefined;
    globalThis.__STDIN_END = undefined;
    globalThis.__TTY_RESIZE = undefined;
  });

  it("holds open input sent before the shims made standard input, then delivers it and the end in order", () => {
    const seen: string[] = [];
    let deliver: ((message: TerminalInput) => void) | undefined;
    const flush = connectInput((listener) => {
      deliver = listener;
    }, false);
    deliver?.({ type: "input", data: new TextEncoder().encode("one\n") });
    deliver?.({ type: "end" });
    expect(seen).toEqual([]);
    globalThis.__STDIN_PUSH = (bytes) => seen.push(new TextDecoder().decode(bytes)) > 0;
    globalThis.__STDIN_END = () => {
      seen.push("end");
    };
    flush();
    expect(seen).toEqual(["one\n", "end"]);
  });

  it("waits, in a terminal, for the terminal's hooks as well as standard input", () => {
    const seen: string[] = [];
    let deliver: ((message: TerminalInput) => void) | undefined;
    const flush = connectInput((listener) => {
      deliver = listener;
    }, true);
    globalThis.__STDIN_PUSH = (bytes) => seen.push(new TextDecoder().decode(bytes)) > 0;
    deliver?.({ type: "resize", cols: 80, rows: 24 });
    expect(seen).toEqual([]);
    globalThis.__TTY_RESIZE = (cols, rows) => {
      seen.push(`${String(cols)}x${String(rows)}`);
    };
    flush();
    expect(seen).toEqual(["80x24"]);
  });
});
