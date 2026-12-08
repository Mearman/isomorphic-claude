import { describe, expect, it, vi } from "vitest";
import { RELAY_HEADER, RELAY_MODE_REMOTE } from "claude-runtime/host/relay.ts";
import {
  CLOUDFLARE_RELAY_REFUSAL,
  handleCloudflareRelay,
  handleWorkerRequest,
  isSameOriginPageRequest,
} from "./relay-worker.ts";

const PAGE_ORIGIN = "https://isomorphic-claude.pages.dev";

describe("isSameOriginPageRequest", () => {
  it("accepts same-origin Sec-Fetch-Site and matching Origin requests", () => {
    expect(
      isSameOriginPageRequest(
        new Request(`${PAGE_ORIGIN}/relay/https/api.anthropic.com/v1/models`, {
          method: "GET",
          headers: { "sec-fetch-site": "same-origin" },
        }),
      ),
    ).toBe(true);

    expect(
      isSameOriginPageRequest(
        new Request(`${PAGE_ORIGIN}/relay/https/api.anthropic.com/v1/messages`, {
          method: "POST",
          headers: { origin: PAGE_ORIGIN, "sec-fetch-site": "same-origin" },
          body: "{}",
        }),
      ),
    ).toBe(true);

    expect(
      isSameOriginPageRequest(
        new Request(`${PAGE_ORIGIN}/relay/https/api.anthropic.com/v1/messages`, {
          method: "POST",
          headers: { origin: PAGE_ORIGIN },
          body: "{}",
        }),
      ),
    ).toBe(true);
  });

  it("rejects headerless requests, direct navigation, and cross-origin requests", () => {
    for (const headers of [
      {},
      { "sec-fetch-site": "none" },
      { "sec-fetch-site": "cross-site" },
      { "sec-fetch-site": "same-site" },
      { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
      { origin: "https://evil.example", "sec-fetch-site": "same-origin" },
      { origin: "not-a-url", "sec-fetch-site": "same-origin" },
    ] as const) {
      expect(
        isSameOriginPageRequest(
          new Request(`${PAGE_ORIGIN}/relay/https/api.anthropic.com/v1/models`, {
            method: "GET",
            headers,
          }),
        ),
      ).toBe(false);
    }
  });
});

describe("handleCloudflareRelay", () => {
  it.each([
    `${PAGE_ORIGIN}/relay`,
    `${PAGE_ORIGIN}/relay/http/api.anthropic.com/v1/models`,
    `${PAGE_ORIGIN}/relay/https/api.anthropic.com:8443/v1/models`,
    `${PAGE_ORIGIN}/relay/https/example.com/`,
    `${PAGE_ORIGIN}/relay/https/anthropic.com.evil.example/v1/models`,
    `${PAGE_ORIGIN}/relay/http/127.0.0.1:18081/v1/messages`,
    `${PAGE_ORIGIN}/relay/https/user:pass@api.anthropic.com/v1/models`,
  ])("refuses disallowed or malformed target %s with 403 and isolation headers", async (url) => {
    const fetchImpl = vi.fn<typeof fetch>();
    const response = await handleCloudflareRelay(
      new Request(url, { headers: { "sec-fetch-site": "same-origin" } }),
      { fetchImpl },
    );

    expect(response.status).toBe(403);
    expect(await response.text()).toBe(CLOUDFLARE_RELAY_REFUSAL);
    expect(response.headers.get(RELAY_HEADER)).toBe(RELAY_MODE_REMOTE);
    expect(response.headers.get("cross-origin-opener-policy")).toBe("same-origin");
    expect(response.headers.get("cross-origin-embedder-policy")).toBe("require-corp");
    expect(response.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("refuses cross-origin and unauthenticated requests before calling upstream", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const responses = await Promise.all(
      [
        {},
        { origin: "https://evil.example" },
        { "sec-fetch-site": "cross-site" },
        { "sec-fetch-site": "none" },
      ].map(async (headers) =>
        handleCloudflareRelay(
          new Request(`${PAGE_ORIGIN}/relay/https/api.anthropic.com/v1/models`, { headers }),
          { fetchImpl },
        ),
      ),
    );
    for (const response of responses) expect(response.status).toBe(403);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("forwards auth/content headers to Anthropic, strips browser/edge headers, drops set-cookie, and sets isolation + remote relay headers", async () => {
    let forwardedUrl = "";
    let forwardedInit: RequestInit | undefined;
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      forwardedUrl =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      forwardedInit = init;

      return Promise.resolve(
        new Response('{"ok":true}', {
          status: 200,
          headers: {
            "content-type": "application/json",
            "set-cookie": "secret=1; HttpOnly",
            "cross-origin-resource-policy": "cross-origin",
            "x-claude-relay": "spoof",
          },
        }),
      );
    });

    const response = await handleCloudflareRelay(
      new Request(`${PAGE_ORIGIN}/relay/https/api.anthropic.com/v1/messages?beta=true`, {
        method: "POST",
        headers: {
          authorization: "Bearer sk-ant-oat01-canary",
          "x-api-key": "sk-ant-api03-canary",
          "anthropic-version": "2023-06-01",
          "anthropic-beta": "oauth-2025-04-20",
          "content-type": "application/json",
          origin: PAGE_ORIGIN,
          referer: `${PAGE_ORIGIN}/`,
          cookie: "session=abc",
          host: "isomorphic-claude.pages.dev",
          "sec-fetch-site": "same-origin",
          "sec-fetch-mode": "cors",
          "cf-connecting-ip": "203.0.113.10",
          "x-forwarded-for": "203.0.113.10",
          "true-client-ip": "203.0.113.10",
        },
        body: '{"model":"claude-sonnet-4-6"}',
      }),
      { fetchImpl },
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('{"ok":true}');
    expect(forwardedUrl).toBe("https://api.anthropic.com/v1/messages?beta=true");
    expect(forwardedInit?.redirect).toBe("manual");

    const sentHeaders = new Headers(forwardedInit?.headers);
    expect(sentHeaders.get("authorization")).toBe("Bearer sk-ant-oat01-canary");
    expect(sentHeaders.get("x-api-key")).toBe("sk-ant-api03-canary");
    expect(sentHeaders.get("anthropic-version")).toBe("2023-06-01");
    expect(sentHeaders.get("anthropic-beta")).toBe("oauth-2025-04-20");
    expect(sentHeaders.get("content-type")).toBe("application/json");
    for (const stripped of [
      "origin",
      "referer",
      "cookie",
      "host",
      "sec-fetch-site",
      "sec-fetch-mode",
      "cf-connecting-ip",
      "x-forwarded-for",
      "true-client-ip",
    ]) {
      expect(sentHeaders.get(stripped)).toBeNull();
    }

    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(response.headers.get(RELAY_HEADER)).toBe(RELAY_MODE_REMOTE);
  });

  it("rewrites redirect Location to /relay and supports manual redirect mode", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Promise.resolve(
        new Response(null, {
          status: 302,
          headers: { location: "https://claude.ai/oauth/authorize?step=2" },
        }),
      ),
    );

    const standardRedirect = await handleCloudflareRelay(
      new Request(`${PAGE_ORIGIN}/relay/https/platform.claude.com/start`, {
        headers: { "sec-fetch-site": "same-origin" },
      }),
      { fetchImpl },
    );
    expect(standardRedirect.status).toBe(302);
    expect(standardRedirect.headers.get("location")).toBe(
      "/relay/https/claude.ai/oauth/authorize?step=2",
    );
    expect(standardRedirect.headers.get("x-relayed-location")).toBeNull();

    const manualRedirect = await handleCloudflareRelay(
      new Request(`${PAGE_ORIGIN}/relay/https/platform.claude.com/start`, {
        headers: { "sec-fetch-site": "same-origin", "x-relay-redirect": "manual" },
      }),
      { fetchImpl },
    );
    expect(manualRedirect.status).toBe(302);
    expect(manualRedirect.headers.get("location")).toBeNull();
    expect(manualRedirect.headers.get("x-relayed-location")).toBe(
      "https://claude.ai/oauth/authorize?step=2",
    );
    const forwardedHeaders = new Headers(fetchImpl.mock.calls[1]?.[1]?.headers);
    expect(forwardedHeaders.get("x-relay-redirect")).toBeNull();
  });

  it("streams upstream SSE chunks unbuffered before the stream closes", async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
        c.enqueue(encoder.encode("data: first\n\n"));
      },
    });
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Promise.resolve(
        new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
      ),
    );

    const response = await handleCloudflareRelay(
      new Request(`${PAGE_ORIGIN}/relay/https/api.anthropic.com/v1/messages`, {
        headers: { "sec-fetch-site": "same-origin" },
      }),
      { fetchImpl },
    );
    const reader = response.body?.getReader();
    if (reader === undefined) throw new Error("missing streamed body");
    const firstRead = await reader.read();
    expect(new TextDecoder().decode(firstRead.value)).toBe("data: first\n\n");

    controller.enqueue(encoder.encode("data: second\n\n"));
    controller.close();
    const secondRead = await reader.read();
    expect(new TextDecoder().decode(secondRead.value)).toBe("data: second\n\n");
    expect((await reader.read()).done).toBe(true);
  });

  it("returns 502 with isolation and relay headers if upstream fetch throws", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Promise.reject(new Error("connect failed")));
    const response = await handleCloudflareRelay(
      new Request(`${PAGE_ORIGIN}/relay/https/api.anthropic.com/v1/messages`, {
        headers: { "sec-fetch-site": "same-origin" },
      }),
      { fetchImpl },
    );

    expect(response.status).toBe(502);
    expect(await response.text()).toContain("api.anthropic.com unreachable: connect failed");
    expect(response.headers.get(RELAY_HEADER)).toBe(RELAY_MODE_REMOTE);
    expect(response.headers.get("cross-origin-opener-policy")).toBe("same-origin");
  });
});

describe("handleWorkerRequest", () => {
  it("delegates non-relay requests to ASSETS when present and returns 404 otherwise", async () => {
    const assetsFetch = vi.fn(async () =>
      Promise.resolve(new Response("asset-ok", { status: 200 })),
    );
    const assetResponse = await handleWorkerRequest({
      request: new Request(`${PAGE_ORIGIN}/index.html`),
      env: { ASSETS: { fetch: assetsFetch } },
    });
    expect(assetResponse.status).toBe(200);
    expect(await assetResponse.text()).toBe("asset-ok");
    expect(assetsFetch).toHaveBeenCalledTimes(1);

    const missingAssetsResponse = await handleWorkerRequest({
      request: new Request(`${PAGE_ORIGIN}/index.html`),
    });
    expect(missingAssetsResponse.status).toBe(404);
    expect(missingAssetsResponse.headers.get(RELAY_HEADER)).toBe(RELAY_MODE_REMOTE);
  });
});
