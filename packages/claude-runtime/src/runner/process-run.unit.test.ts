import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CellSegmenter } from "node-shims/bun/cell-segmenter.ts";
import { installVmInterpreter } from "node-shims/interpreter/install.ts";
import {
  CLI_EXECUTABLE,
  type FrameMessage,
  type Scenario,
  type TerminalInput,
} from "../host/protocol.ts";
import {
  connectInput,
  directBrowserFetch,
  nodeHttpFetch,
  relayedFetch,
  runProcess,
  splitWebSocket,
} from "./process-run.ts";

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

describe("directBrowserFetch", () => {
  it("adds anthropic-dangerous-direct-browser-access on Anthropic hosts while preserving headers and method", async () => {
    const seen: { url: string; method: string; headers: Headers }[] = [];
    const fetching = directBrowserFetch(async (input, init) => {
      const request = new Request(input, init);
      seen.push({ url: request.url, method: request.method, headers: request.headers });

      return Promise.resolve(new Response("ok"));
    });

    await fetching("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": "sk-test" },
      body: "{}",
    });
    await fetching(new URL("https://api.anthropic.com/v1/models"));
    await fetching(
      new Request("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "x-api-key": "sk-req" },
        body: "{}",
      }),
    );

    expect(seen.map((entry) => `${entry.method} ${entry.url}`)).toEqual([
      "POST https://api.anthropic.com/v1/messages",
      "GET https://api.anthropic.com/v1/models",
      "POST https://api.anthropic.com/v1/messages",
    ]);
    expect(seen[0]?.headers.get("anthropic-dangerous-direct-browser-access")).toBe("true");
    expect(seen[0]?.headers.get("x-api-key")).toBe("sk-test");
    expect(seen[1]?.headers.get("anthropic-dangerous-direct-browser-access")).toBe("true");
    expect(seen[2]?.headers.get("anthropic-dangerous-direct-browser-access")).toBe("true");
    expect(seen[2]?.headers.get("x-api-key")).toBe("sk-req");
  });

  it("leaves non-Anthropic hosts and non-HTTP URLs untouched", async () => {
    const seen: Headers[] = [];
    const fetching = directBrowserFetch(async (input, init) => {
      seen.push(new Request(input, init).headers);

      return Promise.resolve(new Response("ok"));
    });

    await fetching("https://registry.npmjs.org/@anthropic-ai/claude-code");
    await fetching("https://example.test/v1/messages", { headers: { authorization: "Bearer x" } });
    await fetching("data:text/plain,hi");

    for (const headers of seen) {
      expect(headers.has("anthropic-dangerous-direct-browser-access")).toBe(false);
    }
    expect(seen[1]?.get("authorization")).toBe("Bearer x");
  });
});

describe("splitWebSocket", () => {
  it("routes same-origin WebSocket URLs to the local constructor and other origins to the remote constructor", () => {
    const calls: string[] = [];
    class LocalWs {
      static readonly OPEN = 1;

      readonly url: string;

      constructor(url: string | URL) {
        this.url = String(url);
        calls.push(`local:${this.url}`);
      }
    }
    class RemoteWs {
      static readonly OPEN = 1;

      readonly url: string;

      constructor(url: string | URL, options?: unknown) {
        this.url = String(url);
        calls.push(`remote:${this.url}:${JSON.stringify(options ?? null)}`);
      }
    }
    const Split = splitWebSocket(
      LocalWs as unknown as typeof WebSocket,
      RemoteWs as unknown as typeof WebSocket,
      "http://127.0.0.1:5173",
    );

    expect(Split.OPEN).toBe(1);
    new Split("ws://127.0.0.1:5173/loopback/45678");
    new (
      Split as unknown as new (url: string, options: { headers: Record<string, string> }) => unknown
    )("ws://127.0.0.1:54321/", { headers: { "x-claude-code-ide-authorization": "tok" } });

    expect(calls).toEqual([
      "local:ws://127.0.0.1:5173/loopback/45678",
      'remote:ws://127.0.0.1:54321/:{"headers":{"x-claude-code-ide-authorization":"tok"}}',
    ]);
  });

  it("passes malformed URLs to the remote constructor instead of throwing TypeError early", () => {
    const seen: string[] = [];
    class LocalWs {
      static readonly OPEN = 1;

      readonly url: string;

      constructor(url: string | URL) {
        this.url = String(url);
        seen.push(`local:${this.url}`);
      }
    }
    class RemoteWs {
      static readonly OPEN = 1;

      readonly url: string;

      constructor(url: string | URL) {
        this.url = String(url);
        seen.push(`remote:${this.url}`);
      }
    }
    const Split = splitWebSocket(
      LocalWs as unknown as typeof WebSocket,
      RemoteWs as unknown as typeof WebSocket,
      "http://127.0.0.1:5173",
    );

    new Split("ws://[invalid");
    expect(seen).toEqual(["remote:ws://[invalid"]);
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

describe("runProcess", () => {
  const DAY_MS = 86_400_000;
  // `runProcess` schedules `ticker` before startup and `poll` once `installVmInterpreter` and the bundle import finish.
  const POLL_TIMERS = 2;
  const scenario: Scenario = {
    args: [],
    env: {},
    files: {},
    cwd: "/work",
    // A program that loads and never exits by itself.
    bundleUrl: "data:text/javascript,export {};",
    assets: {},
  };

  let clockOffset = 0;

  beforeAll(async () => {
    // Compile the QuickJS interpreter before fake timers start so the time-limit test never races startup under load.
    await installVmInterpreter();
  });

  beforeEach(() => {
    clockOffset = 0;
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearInterval", "performance"] });
    const baseNow = performance.now.bind(performance);
    vi.spyOn(performance, "now").mockImplementation(() => baseNow() + clockOffset);
    vi.stubGlobal("addEventListener", () => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    globalThis.__EXIT = undefined;
    globalThis.__PROCESS_INIT = undefined;
    globalThis.__BUN_INIT = undefined;
  });

  /** Starts a run of `given` and returns the messages it has posted, which grow as it goes, and its end. */
  async function started(
    given: Readonly<Scenario>,
  ): Promise<{ posted: FrameMessage[]; ended: Promise<void> }> {
    // A run takes over the console's methods and fetch for the process it runs.
    const { log, info, error, warn } = console;
    const originalFetch = globalThis.fetch;
    const originalNodeHttpFetch = globalThis.__NODE_HTTP_FETCH;
    const posted: FrameMessage[] = [];
    const ended = runProcess({
      scenario: given,
      post: (message) => {
        posted.push(message);
      },
      files: undefined,
      held: undefined,
      input: () => undefined,
    }).finally(() => {
      console.log = log;
      console.info = info;
      console.error = error;
      console.warn = warn;
      globalThis.fetch = originalFetch;
      globalThis.__NODE_HTTP_FETCH = originalNodeHttpFetch;
    });
    // Wait until `runProcess` has finished loading the interpreter and bundle and scheduled its exit poll (`ticker` + `poll`).
    await vi.dynamicImportSettled();
    const waitForPolling = async (): Promise<void> => {
      if (vi.getTimerCount() >= POLL_TIMERS) return;
      await nextTurn();
      await waitForPolling();
    };
    await waitForPolling();

    return { posted, ended };
  }

  const outcomes = (posted: readonly FrameMessage[]) =>
    posted.filter((message) => message.type === "done");

  it("ends a process that has not exited when the scenario's time limit passes", async () => {
    const { posted, ended } = await started({ ...scenario, timeoutMs: 60_000 });
    await vi.advanceTimersByTimeAsync(120_000);
    await ended;

    expect(outcomes(posted)).toMatchObject([{ exit: null, errors: [] }]);
  });

  it("leaves a process with no time limit running until it exits", async () => {
    const { posted, ended } = await started(scenario);
    // Advance the monotonic clock past a full day without firing a million fake-timer ticks.
    clockOffset = DAY_MS;
    await vi.advanceTimersByTimeAsync(1000);

    expect(outcomes(posted)).toEqual([]);
    globalThis.__EXIT = 0;
    await vi.advanceTimersByTimeAsync(1000);
    await ended;
    expect(outcomes(posted)).toMatchObject([{ exit: 0 }]);
    expect(globalThis.__PROCESS_INIT?.execPath).toBe(CLI_EXECUTABLE);
    expect(globalThis.__PROCESS_INIT?.embeddedPrograms).toEqual(["rg"]);
    expect(globalThis.__BUN_INIT).toEqual({
      isStandaloneExecutable: true,
      ant: { CellSegmenter },
    });
    globalThis.__OPEN_URL?.("https://claude.ai/oauth/authorize");
    expect(posted).toContainEqual({
      type: "open-url",
      url: "https://claude.ai/oauth/authorize",
    });
  });
});
