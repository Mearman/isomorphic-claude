import { describe, expect, it } from "vitest";
import { nodeHttpFetch, relayedFetch, relayOf } from "./process-run.ts";

const ASKED = "https://service.invalid/api/hello";
const RELAY = "http://127.0.0.1:5173/relay/api/hello";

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
  it("asks the relay for a named address, however the address is given, keeping the request", async () => {
    const { made, fetcher } = recording();
    const fetching = relayedFetch(fetcher, { [ASKED]: RELAY });

    await fetching(ASKED, { method: "HEAD" });
    await fetching(new URL(ASKED));
    await fetching(new Request(ASKED, { method: "POST", body: "x" }));

    expect(made).toEqual([`HEAD ${RELAY}`, `GET ${RELAY}`, `POST ${RELAY}`]);
  });

  it("passes every other address on unchanged", async () => {
    const { made, fetcher } = recording();
    const fetching = relayedFetch(fetcher, { [ASKED]: RELAY });

    await fetching(`${ASKED}?x=1`);
    await fetching("https://service.invalid/api/other");

    expect(made).toEqual([`GET ${ASKED}?x=1`, "GET https://service.invalid/api/other"]);
  });
});

describe("relayOf", () => {
  const relays = {
    "https://service.invalid/": "http://127.0.0.1:5173/service/",
    "https://service.invalid/api/hello": "http://127.0.0.1:5173/hello",
    "https://service.invalid/deep/": "http://127.0.0.1:5173/deep/",
  };

  it("sends an address under a key ending in / to that key's relay with the rest of the address, query included", () => {
    expect(relayOf(relays, "https://service.invalid/v1/messages?beta=true")).toBe(
      "http://127.0.0.1:5173/service/v1/messages?beta=true",
    );
  });

  it("prefers the exact key, then the longest key the address starts with", () => {
    expect(relayOf(relays, "https://service.invalid/api/hello")).toBe(
      "http://127.0.0.1:5173/hello",
    );
    expect(relayOf(relays, "https://service.invalid/deep/x")).toBe("http://127.0.0.1:5173/deep/x");
  });

  it("relays nothing for another host, or one whose name only starts the same", () => {
    expect(relayOf(relays, "https://other.invalid/v1")).toBeUndefined();
    expect(relayOf(relays, "https://service.invalid.example/v1")).toBeUndefined();
    expect(relayOf(relays, "https://service.invalid")).toBeUndefined();
  });

  it("is what relayedFetch asks for an address under a key", async () => {
    const { made, fetcher } = recording();

    await relayedFetch(fetcher, relays)("https://service.invalid/v1/messages", { method: "POST" });

    expect(made).toEqual(["POST http://127.0.0.1:5173/service/v1/messages"]);
  });
});

describe("nodeHttpFetch", () => {
  const ORIGIN = "http://127.0.0.1:5173";

  it("sends an address no relay names to the page server's Node http relay, keeping the request", async () => {
    const { made, fetcher } = recording();
    const fetching = nodeHttpFetch(fetcher, {}, ORIGIN);

    await fetching("https://api.anthropic.com/api/web/domain_info?domain=example.com");
    await fetching(new Request("http://127.0.0.1:4318/v1/logs", { method: "POST", body: "x" }));

    expect(made).toEqual([
      `GET ${ORIGIN}/net/https/api.anthropic.com/api/web/domain_info?domain=example.com`,
      `POST ${ORIGIN}/net/http/127.0.0.1:4318/v1/logs`,
    ]);
  });

  it("leaves an address a relay names, and one on the page's own origin, to the run's fetch", async () => {
    const { made, fetcher } = recording();
    const fetching = nodeHttpFetch(fetcher, { [ASKED]: RELAY }, ORIGIN);

    await fetching(ASKED);
    await fetching(`${ORIGIN}/gw/18081/v1/models`);

    expect(made).toEqual([`GET ${ASKED}`, `GET ${ORIGIN}/gw/18081/v1/models`]);
  });

  it("puts back the location of a redirect the relay carried in its own header", async () => {
    const fetching = nodeHttpFetch(
      async () =>
        Promise.resolve(
          new Response(null, { status: 302, headers: { "x-relayed-location": "/elsewhere" } }),
        ),
      {},
      ORIGIN,
    );

    const reply = await fetching("https://example.test/from");

    expect(reply.status).toBe(302);
    expect(reply.headers.get("location")).toBe("/elsewhere");
    expect(reply.headers.has("x-relayed-location")).toBe(false);
  });
});
