import { describe, expect, it } from "vitest";
import { relayedFetch } from "./process-run.ts";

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
