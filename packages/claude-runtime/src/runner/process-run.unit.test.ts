import { afterEach, describe, expect, it } from "vitest";
import type { TerminalInput } from "../host/protocol.ts";
import { connectInput, relayedFetch, relayOf } from "./process-run.ts";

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
