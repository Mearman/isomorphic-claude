import { describe, expect, it } from "vitest";
import { nodeHttpFetch, relayedFetch } from "./process-run.ts";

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
