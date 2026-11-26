import { describe, expect, it } from "vitest";
import { relayedFetch } from "./process-run.ts";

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
