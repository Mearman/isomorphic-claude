import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import http from "node:http";
import type { IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as netConnect } from "node:net";
import { EventEmitter } from "node:events";
import { text } from "node:stream/consumers";
import { afterEach, describe, expect, it } from "vitest";
import { call, closeServer, listenOnFreePort } from "claude-runtime/testing/http-client.ts";
import { bridgePort } from "claude-runtime/runner/process-run.ts";
import { isProviderError } from "providers-contract/errors.ts";
import { createRemoteProvider } from "provider-remote/client.ts";
import { connect } from "provider-remote/websocket-transport.ts";
import { startSandboxAgent } from "sandbox-agent/src/agent.ts";
import { isRelayUrl, relayedLocation, relayTarget } from "claude-runtime/host/relay.ts";
import {
  AGENT_REFUSAL,
  agentTarget,
  DEFAULT_RELAY_POLICY,
  gatewayTarget,
  handleRelay,
  handleUpgrade,
  isAgentUrl,
  isGatewayUrl,
  isPageRequest,
  isRelayed,
  isSameOrigin,
  proxyToGateway,
  refuse,
  relayPolicyFrom,
  type RelayPolicy,
} from "./proxy.ts";

const open: http.Server[] = [];
/** What else a test started, stopped after it. */
const stops: (() => Promise<void> | void)[] = [];

/** Starts a loopback server whose connections are all closed after the test. */
async function listen(
  handler: http.RequestListener,
): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer(handler);
  open.push(server);
  const port = await listenOnFreePort(server);

  return { server, port };
}

/** A front server that relays every `/gw/` request as the real server does. */
async function front(): Promise<number> {
  const { port } = await listen((request, response) => {
    const target = gatewayTarget(request.url ?? "");
    if (target === undefined) refuse(response);
    else proxyToGateway(request, response, target);
  });

  return port;
}

/** A promise with its resolver exposed. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });

  return { promise, resolve };
}

afterEach(async () => {
  await Promise.all(stops.splice(0).map(async (stop) => stop()));
  await Promise.all(
    open.splice(0).map(async (server) => (server.listening ? closeServer(server) : undefined)),
  );
});

describe("gatewayTarget", () => {
  it("accepts a decimal port from 1024 to 65535 with its path and query", () => {
    expect(gatewayTarget("/gw/18081/v1/messages")).toEqual({ port: 18081, path: "/v1/messages" });
    expect(gatewayTarget("/gw/1024")).toEqual({ port: 1024, path: "/" });
    expect(gatewayTarget("/gw/65535/")).toEqual({ port: 65535, path: "/" });
    expect(gatewayTarget("/gw/8080?a=1")).toEqual({ port: 8080, path: "/?a=1" });
    expect(gatewayTarget("/gw/8080/a/b?c=d&e=f")).toEqual({ port: 8080, path: "/a/b?c=d&e=f" });
  });

  it.each([
    "/gw/80/x",
    "/gw/0/x",
    "/gw/1023/x",
    "/gw/65536/x",
    "/gw/99999/x",
    "/gw/123456/x",
    "/gw/08080/x",
    "/gw/abc/x",
    "/gw/80a0/x",
    "/gw/-8080/x",
    "/gw/8080.5/x",
    "/gw/0x1F90/x",
    "/gw/",
    "/gw",
    "/gw//x",
    "/gw/localhost:8080/x",
    "/gw/127.0.0.1:8080/x",
    "/gw/example.com/x",
    "/gw/8080x",
    "/gw/@evil.example:8080/x",
    "gw/8080/x",
    "/x/gw/8080/x",
  ])("refuses %s", (url) => {
    expect(gatewayTarget(url)).toBeUndefined();
  });

  it("recognises relay URLs so a malformed one is refused and never served as a file", () => {
    expect(isGatewayUrl("/gw")).toBe(true);
    expect(isGatewayUrl("/gw/x")).toBe(true);
    expect(isGatewayUrl("/gwx")).toBe(false);
  });
});

describe("proxyToGateway", () => {
  it("passes method, headers with host rewritten, and body through, and returns status and headers", async () => {
    let seen:
      { method: string; url: string; headers: IncomingHttpHeaders; body: string } | undefined;
    const gateway = await listen((request, response) => {
      text(request).then(
        (body) => {
          seen = {
            method: request.method ?? "",
            url: request.url ?? "",
            headers: request.headers,
            body,
          };
          response.writeHead(201, { "x-gateway": "yes", "content-type": "text/plain" });
          response.end("created");
        },
        () => undefined,
      );
    });
    const port = await front();
    const answer = await call({
      port,
      path: `/gw/${String(gateway.port)}/v1/messages?beta=true`,
      method: "POST",
      headers: { "x-api-key": "k", host: "page.example", "content-type": "application/json" },
      body: '{"a":1}',
    });
    expect(answer.status).toBe(201);
    expect(answer.headers["x-gateway"]).toBe("yes");
    expect(answer.body).toBe("created");
    expect(seen).toMatchObject({ method: "POST", url: "/v1/messages?beta=true", body: '{"a":1}' });
    expect(seen?.headers["x-api-key"]).toBe("k");
    expect(seen?.headers.host).toBe(`127.0.0.1:${String(gateway.port)}`);
  });

  it("does not let a gateway override the isolation headers", async () => {
    const gateway = await listen((_request, response) => {
      response.writeHead(200, { "cross-origin-resource-policy": "cross-origin" });
      response.end("ok");
    });
    const { server, port } = await listen((request, response) => {
      response.setHeader("cross-origin-resource-policy", "same-origin");
      const target = gatewayTarget(request.url ?? "");
      if (target) proxyToGateway(request, response, target);
    });
    expect(server.listening).toBe(true);
    const answer = await call({ port, path: `/gw/${String(gateway.port)}/` });
    expect(answer.headers["cross-origin-resource-policy"]).toBe("same-origin");
  });

  it("streams chunks to the client before the gateway finishes", async () => {
    const release = deferred();
    const gateway = await listen((_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write("data: one\n\n");
      release.promise.then(
        () => {
          response.end("data: two\n\n");
        },
        () => undefined,
      );
    });
    const port = await front();
    const received: string[] = [];
    const first = deferred();
    const finished = new Promise<void>((resolve, reject) => {
      http
        .get(
          { host: "127.0.0.1", port, path: `/gw/${String(gateway.port)}/stream`, agent: false },
          (reply) => {
            reply.setEncoding("utf8");
            reply.on("data", (chunk: string) => {
              received.push(chunk);
              first.resolve();
            });
            reply.on("end", resolve);
          },
        )
        .on("error", reject);
    });
    await first.promise;
    expect(received.join("")).toBe("data: one\n\n");
    release.resolve();
    await finished;
    expect(received.join("")).toBe("data: one\n\ndata: two\n\n");
  });

  it("answers 502 with the reason when nothing listens on the port", async () => {
    const closed = await listen(() => undefined);
    const dead = closed.port;
    await closeServer(closed.server);
    const port = await front();
    const answer = await call({ port, path: `/gw/${String(dead)}/x` });
    expect(answer.status).toBe(502);
    expect(answer.body).toContain(`gateway on port ${String(dead)} unreachable`);
    expect(answer.body).toContain("ECONNREFUSED");
  });

  it("refuses with 403 and a clear message for a port outside the range", async () => {
    const port = await front();
    const urls = ["/gw/80/x", "/gw/1023/x", "/gw/65536/x", "/gw/abc/x", "/gw/localhost:8080/x"];
    const answers = await Promise.all(urls.map(async (path) => call({ port, path })));
    for (const answer of answers) {
      expect(answer.status).toBe(403);
      expect(answer.body).toContain("only /gw/<port>");
    }
  });

  it("destroys the upstream request when the client goes away", async () => {
    const reached = deferred();
    const closed = deferred();
    let upstreamClosed = false;
    const gateway = await listen((request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write("data: hello\n\n");
      reached.resolve();
      request.on("close", () => {
        response.destroy();
      });
      response.on("close", () => {
        upstreamClosed = true;
        closed.resolve();
      });
    });
    const port = await front();
    const request = http.get({
      host: "127.0.0.1",
      port,
      path: `/gw/${String(gateway.port)}/stream`,
      agent: false,
    });
    request.on("error", () => undefined);
    request.on("response", (reply) => {
      reply.on("error", () => undefined);
      reply.resume();
    });
    await reached.promise;
    request.destroy();
    await closed.promise;
    expect(upstreamClosed).toBe(true);
  });
});

describe("relayTarget", () => {
  it("reads the scheme, the host, the port and the path with its query", () => {
    expect(relayTarget("/relay/https/api.anthropic.com/v1/messages?beta=true")).toEqual({
      scheme: "https",
      host: "api.anthropic.com",
      port: undefined,
      path: "/v1/messages?beta=true",
    });
    expect(relayTarget("/relay/http/127.0.0.1:8080")).toEqual({
      scheme: "http",
      host: "127.0.0.1",
      port: 8080,
      path: "/",
    });
    expect(relayTarget("/relay/http/[::1]:8080?x=1")).toMatchObject({
      host: "[::1]",
      path: "/?x=1",
    });
  });

  it("refuses another scheme, a user name or password, an empty host and a malformed port", () => {
    for (const url of [
      "/relay/ftp/example.com/x",
      "/relay/https/user:pass@example.com/x",
      "/relay/https/user@example.com/x",
      "/relay/https//x",
      "/relay/https/example.com:99999/x",
      "/relay/https",
      "/relay",
    ]) {
      expect(relayTarget(url)).toBeUndefined();
    }
  });

  it("names its own urls, so a malformed one is refused and never served as a file", () => {
    expect(isRelayUrl("/relay")).toBe(true);
    expect(isRelayUrl("/relay/https/x")).toBe(true);
    expect(isRelayUrl("/relayed")).toBe(false);
  });
});

describe("isRelayed", () => {
  const target = (url: string) => {
    const read = relayTarget(url);
    if (read === undefined) throw new Error(`not a relay url: ${url}`);

    return read;
  };

  it("reaches Anthropic's hosts over https and loopback ports from 1024 to 65535 by default", () => {
    expect(isRelayed(DEFAULT_RELAY_POLICY, target("/relay/https/api.anthropic.com/v1"))).toBe(true);
    expect(isRelayed(DEFAULT_RELAY_POLICY, target("/relay/https/platform.claude.com/v1"))).toBe(
      true,
    );
    expect(isRelayed(DEFAULT_RELAY_POLICY, target("/relay/http/127.0.0.1:41234/mcp"))).toBe(true);
    expect(isRelayed(DEFAULT_RELAY_POLICY, target("/relay/http/localhost:1024/"))).toBe(true);
  });

  it("refuses by default any other host, Anthropic's over plain http, and a privileged loopback port", () => {
    expect(isRelayed(DEFAULT_RELAY_POLICY, target("/relay/https/example.com/"))).toBe(false);
    expect(isRelayed(DEFAULT_RELAY_POLICY, target("/relay/https/anthropic.com.example.com/"))).toBe(
      false,
    );
    expect(isRelayed(DEFAULT_RELAY_POLICY, target("/relay/http/api.anthropic.com/"))).toBe(false);
    expect(isRelayed(DEFAULT_RELAY_POLICY, target("/relay/http/127.0.0.1/"))).toBe(false);
    expect(isRelayed(DEFAULT_RELAY_POLICY, target("/relay/http/127.0.0.1:22/"))).toBe(false);
  });

  it("reaches the hosts the server's configuration lists, and with anyHost every host", () => {
    const listed: RelayPolicy = { hosts: ["gateway.example.com"], anyHost: false };

    expect(isRelayed(listed, target("/relay/https/gateway.example.com/v1"))).toBe(true);
    expect(isRelayed(listed, target("/relay/http/eu.gateway.example.com/v1"))).toBe(true);
    expect(isRelayed(listed, target("/relay/https/example.com/"))).toBe(false);
    expect(isRelayed({ hosts: [], anyHost: true }, target("/relay/https/example.com/"))).toBe(true);
  });

  it("is read from the server's environment and from nothing else", () => {
    expect(relayPolicyFrom({})).toEqual(DEFAULT_RELAY_POLICY);
    expect(
      relayPolicyFrom({ RELAY_HOSTS: " a.example, ,b.example ", RELAY_ANY_HOST: "0" }),
    ).toEqual({ hosts: ["a.example", "b.example"], anyHost: false });
    expect(relayPolicyFrom({ RELAY_ANY_HOST: "1" }).anyHost).toBe(true);
    expect(() => relayPolicyFrom({ RELAY_ANY_HOST: "yes" })).toThrow();
  });
});

describe("isPageRequest", () => {
  const request = (headers: Readonly<Record<string, string>>) => ({
    headers: { host: "127.0.0.1:5173", ...headers },
  });

  it("admits the page's own origin, a top-level visit and a client that is not a browser, and nothing from another site", () => {
    expect(isPageRequest(request({ "sec-fetch-site": "same-origin" }))).toBe(true);
    expect(isPageRequest(request({ "sec-fetch-site": "none" }))).toBe(true);
    expect(isPageRequest(request({}))).toBe(true);
    expect(isPageRequest(request({ origin: "http://127.0.0.1:5173" }))).toBe(true);
    expect(isPageRequest(request({ "sec-fetch-site": "cross-site" }))).toBe(false);
    expect(isPageRequest(request({ "sec-fetch-site": "same-site" }))).toBe(false);
    expect(isPageRequest(request({ origin: "http://localhost:5173" }))).toBe(false);
  });
});

describe("relayedLocation", () => {
  const target = {
    scheme: "https",
    host: "platform.claude.com",
    port: undefined,
    path: "/a/b",
  } as const;

  it("keeps a redirect on the relay, read against the address that was asked for", () => {
    expect(relayedLocation("https://claude.ai/login?x=1", target)).toBe(
      "/relay/https/claude.ai/login?x=1",
    );
    expect(relayedLocation("/c", target)).toBe("/relay/https/platform.claude.com/c");
    expect(relayedLocation("d", target)).toBe("/relay/https/platform.claude.com/a/d");
  });

  it("leaves an address the relay cannot carry as it is", () => {
    expect(relayedLocation("mailto:someone@example.com", target)).toBe(
      "mailto:someone@example.com",
    );
  });
});

describe("handleRelay", () => {
  /** A front server that relays every `/relay` request under `policy`, sending each to the server on `upstreamPort`. */
  async function relayFront(upstreamPort: number, policy: Readonly<RelayPolicy>): Promise<number> {
    const { port } = await listen((request, response) => {
      handleRelay(request, response, policy, () => `http://127.0.0.1:${String(upstreamPort)}`);
    });

    return port;
  }

  it("passes the key and the body on, drops the browser's origin, referer, cookie and sec headers, and names the target's host", async () => {
    let seen: IncomingHttpHeaders = {};
    let seenUrl = "";
    let seenBody = "";
    const upstream = await listen((request, response) => {
      seen = request.headers;
      seenUrl = request.url ?? "";
      void text(request).then((body) => {
        seenBody = body;
        response.writeHead(200, { "content-type": "text/plain", "set-cookie": "s=1" });
        response.end("ok");
      });
    });
    const port = await relayFront(upstream.port, DEFAULT_RELAY_POLICY);
    const reply = await new Promise<{ body: string; headers: IncomingHttpHeaders }>(
      (resolve, reject) => {
        const outgoing = http.request(
          {
            host: "127.0.0.1",
            port,
            path: "/relay/https/api.anthropic.com/v1/messages",
            method: "POST",
            headers: {
              "x-api-key": "canary-key",
              authorization: "Bearer canary-token",
              origin: `http://127.0.0.1:${String(port)}`,
              referer: `http://127.0.0.1:${String(port)}/`,
              cookie: "a=b",
              "sec-fetch-mode": "cors",
              "sec-fetch-site": "same-origin",
              "x-forwarded-for": "1.2.3.4",
            },
          },
          (incoming) => {
            void text(incoming).then((body) => {
              resolve({ body, headers: incoming.headers });
            }, reject);
          },
        );
        outgoing.on("error", reject);
        outgoing.end('{"model":"m"}');
      },
    );

    expect(reply.body).toBe("ok");
    expect(reply.headers["set-cookie"]).toBeUndefined();
    expect(seenUrl).toBe("/v1/messages");
    expect(seenBody).toBe('{"model":"m"}');
    expect(seen["x-api-key"]).toBe("canary-key");
    expect(seen.authorization).toBe("Bearer canary-token");
    expect(seen.host).toBe("api.anthropic.com");
    for (const name of [
      "origin",
      "referer",
      "cookie",
      "sec-fetch-mode",
      "sec-fetch-site",
      "x-forwarded-for",
    ]) {
      expect(seen[name]).toBeUndefined();
    }
  });

  it("rewrites a redirect to stay on the relay", async () => {
    const upstream = await listen((_request, response) => {
      response.writeHead(302, { location: "https://claude.ai/next" });
      response.end();
    });
    const port = await relayFront(upstream.port, DEFAULT_RELAY_POLICY);
    const reply = await call({ port, path: "/relay/https/platform.claude.com/start" });

    expect(reply.status).toBe(302);
    expect(reply.headers.location).toBe("/relay/https/claude.ai/next");
  });

  it("hands a redirect back unfollowed, its location as sent, to a client that asks for it, and forwards none of the asking", async () => {
    let asked: string | undefined = "";
    const upstream = await listen((request, response) => {
      asked = request.headers["x-relay-redirect"]?.toString();
      response.writeHead(302, { location: "/elsewhere" });
      response.end();
    });
    const port = await relayFront(upstream.port, DEFAULT_RELAY_POLICY);
    const reply = await call({
      port,
      path: "/relay/https/platform.claude.com/start",
      headers: { "x-relay-redirect": "manual" },
    });

    expect(reply.status).toBe(302);
    expect(reply.headers.location).toBeUndefined();
    expect(reply.headers["x-relayed-location"]).toBe("/elsewhere");
    expect(asked).toBeUndefined();
  });

  it("refuses with 403, before connecting anywhere, a host the policy does not admit and a malformed address", async () => {
    let reached = 0;
    const upstream = await listen((_request, response) => {
      reached += 1;
      response.end("reached");
    });
    const port = await relayFront(upstream.port, DEFAULT_RELAY_POLICY);

    const refused = await Promise.all(
      ["/relay/https/example.com/", "/relay/ftp/example.com/", "/relay"].map(async (path) =>
        call({ port, path }),
      ),
    );

    expect(refused.map((reply) => reply.status)).toEqual([403, 403, 403]);
    expect(refused.every((reply) => reply.body.includes("refused"))).toBe(true);
    expect(reached).toBe(0);
  });

  it("relays only a request from a page of its own origin, or from a client that is not a browser", async () => {
    let reached = 0;
    const upstream = await listen((_request, response) => {
      reached += 1;
      response.end("reached");
    });
    const port = await relayFront(upstream.port, DEFAULT_RELAY_POLICY);
    const path = "/relay/https/api.anthropic.com/v1/messages";
    const own = `http://127.0.0.1:${String(port)}`;
    const answers = await Promise.all(
      [
        { origin: own, "sec-fetch-site": "same-origin" },
        {},
        { origin: "https://evil.example" },
        { "sec-fetch-site": "cross-site" },
        { "sec-fetch-site": "same-site" },
        { origin: own, "sec-fetch-site": "cross-site" },
      ].map(async (headers) => call({ port, path, headers })),
    );

    expect(answers.map((answer) => answer.status)).toEqual([200, 200, 403, 403, 403, 403]);
    expect(reached).toBe(2);
  });

  it("never relays to its own port, which would make it ask itself", async () => {
    const port = await relayFront(1, DEFAULT_RELAY_POLICY);
    const refused = await Promise.all(
      [`/relay/http/127.0.0.1:${String(port)}/relay`, `/relay/http/localhost:${String(port)}/`].map(
        async (path) => call({ port, path }),
      ),
    );

    expect(refused.map((answer) => answer.status)).toEqual([403, 403]);
  });

  it("is widened only by the server's own settings: nothing a request carries adds a host", async () => {
    let reached = 0;
    const upstream = await listen((_request, response) => {
      reached += 1;
      response.end("reached");
    });
    const port = await relayFront(upstream.port, DEFAULT_RELAY_POLICY);
    const refused = await call({
      port,
      path: "/relay/https/example.com/?RELAY_HOSTS=example.com&RELAY_ANY_HOST=1",
      headers: {
        "relay-hosts": "example.com",
        "x-relay-any-host": "1",
        cookie: "RELAY_ANY_HOST=1",
      },
    });
    const widened = await relayFront(
      upstream.port,
      relayPolicyFrom({ RELAY_HOSTS: "example.com" }),
    );
    const allowed = await call({ port: widened, path: "/relay/https/example.com/" });

    expect(refused.status).toBe(403);
    expect(allowed.status).toBe(200);
    expect(reached).toBe(1);
  });

  it("answers 502 with the reason when the upstream cannot be reached", async () => {
    const dead = await listen(() => undefined);
    const deadPort = dead.port;
    await closeServer(dead.server);
    const port = await relayFront(deadPort, DEFAULT_RELAY_POLICY);
    const reply = await call({ port, path: "/relay/https/api.anthropic.com/v1/messages" });

    expect(reply.status).toBe(502);
    expect(reply.body).toContain("unreachable");
  });
});

describe("agentTarget", () => {
  it("accepts a decimal port from 1024 to 65535 with its path, as the gateway relay does", () => {
    expect(agentTarget("/agent/41234")).toEqual({ port: 41234, path: "/" });
    expect(agentTarget("/agent/1024/")).toEqual({ port: 1024, path: "/" });
    expect(agentTarget("/agent/65535?a=1")).toEqual({ port: 65535, path: "/?a=1" });
  });

  it.each([
    "/agent/80",
    "/agent/1023",
    "/agent/65536",
    "/agent/08080",
    "/agent/localhost:8080",
    "/agent/127.0.0.1:8080/x",
    "/agent/example.com/x",
    "/agent/@evil.example:8080/x",
    "/agent/",
    "/agent",
    "/agents/8080",
    "/gw/8080",
  ])("refuses %s", (url) => {
    expect(agentTarget(url)).toBeUndefined();
  });

  it("recognises the relay's URLs so a malformed one is refused", () => {
    expect(isAgentUrl("/agent")).toBe(true);
    expect(isAgentUrl("/agent/x")).toBe(true);
    expect(isAgentUrl("/agentx")).toBe(false);
  });
});

describe("isSameOrigin", () => {
  const request = (headers: IncomingHttpHeaders): { headers: IncomingHttpHeaders } => ({ headers });

  it("lets through a page of the server's own origin and a client that is not a browser page", () => {
    expect(isSameOrigin(request({ host: "127.0.0.1:5173", origin: "http://127.0.0.1:5173" }))).toBe(
      true,
    );
    expect(isSameOrigin(request({ host: "127.0.0.1:5173" }))).toBe(true);
  });

  it("refuses a page of any other origin, and an origin that is not a URL", () => {
    expect(isSameOrigin(request({ host: "127.0.0.1:5173", origin: "https://evil.example" }))).toBe(
      false,
    );
    expect(isSameOrigin(request({ host: "127.0.0.1:5173", origin: "http://127.0.0.1:5174" }))).toBe(
      false,
    );
    expect(isSameOrigin(request({ host: "127.0.0.1:5173", origin: "null" }))).toBe(false);
    expect(isSameOrigin(request({ origin: "http://127.0.0.1:5173" }))).toBe(false);
  });
});

/** A made-up token for an agent that lives only as long as the test. */
const AGENT_TOKEN = "relay-test-throwaway-token";

/** A sandbox agent over a temporary directory, stopped and removed after the test. */
async function agent(): Promise<number> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-relay-")));
  const running = await startSandboxAgent({ root, token: AGENT_TOKEN, port: 0 });
  stops.push(async () => {
    await running.close();
    rmSync(root, { recursive: true, force: true });
  });

  return running.port;
}

/** A front server that relays upgrades as the real server does. */
async function agentFront(): Promise<number> {
  const { server, port } = await listen((_request, response) => {
    response.writeHead(404);
    response.end();
  });
  server.on("upgrade", handleUpgrade);

  return port;
}

/** What the front answers to an upgrade request to `url` with `headers`: the status line and body of a refusal, or the status of an accepted handshake. */
async function upgradeAnswer(
  port: number,
  url: string,
  headers: Readonly<Record<string, string>> = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const outgoing = http.request({
      host: "127.0.0.1",
      port,
      path: url,
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        ...headers,
      },
    });
    outgoing.on("upgrade", (incoming, socket) => {
      socket.destroy();
      resolve({ status: incoming.statusCode ?? 0, body: "" });
    });
    outgoing.on("response", (incoming) => {
      void text(incoming).then((body) => {
        resolve({ status: incoming.statusCode ?? 0, body });
      }, reject);
    });
    outgoing.on("error", reject);
    outgoing.end();
  });
}

describe("handleUpgrade", () => {
  it("relays a WebSocket to a sandbox agent on a loopback port, frames and all", async () => {
    const agentPort = await agent();
    const port = await agentFront();
    const transport = await connect(`ws://127.0.0.1:${String(port)}/agent/${String(agentPort)}`, {
      token: AGENT_TOKEN,
    });
    stops.push(() => {
      transport.close();
    });
    const info = await createRemoteProvider(transport).process.info({});

    expect(info.background).toBe(true);
  });

  it("passes the agent's refusal of a wrong token back to the client", async () => {
    const agentPort = await agent();
    const port = await agentFront();
    const refused = await connect(`ws://127.0.0.1:${String(port)}/agent/${String(agentPort)}`, {
      token: "wrong",
    }).then(
      () => "accepted",
      (error: unknown) => (isProviderError(error) ? error.data.code : String(error)),
    );

    expect(refused).toBe("EACCES");
  });

  it("refuses a page of another origin with 403, before reaching the agent", async () => {
    const agentPort = await agent();
    const port = await agentFront();
    const answer = await upgradeAnswer(port, `/agent/${String(agentPort)}`, {
      origin: "https://evil.example",
    });

    expect(answer).toEqual({ status: 403, body: AGENT_REFUSAL });
  });

  it.each(["/agent/80", "/agent/example.com", "/gw/18081", "/elsewhere"])(
    "refuses an upgrade to %s with 403",
    async (url) => {
      const port = await agentFront();

      expect(await upgradeAnswer(port, url)).toEqual({ status: 403, body: AGENT_REFUSAL });
    },
  );

  it("answers 502 with the reason when nothing listens on the port", async () => {
    const dead = await listen(() => undefined);
    const deadPort = dead.port;
    await closeServer(dead.server);
    const port = await agentFront();
    const answer = await upgradeAnswer(port, `/agent/${String(deadPort)}`);

    expect(answer.status).toBe(502);
    expect(answer.body).toContain("unreachable");
  });
});

/** How often a test looks again for a port to be bound or let go. */
const POLL_MS = 20;

describe("the loopback bridge", () => {
  /** A free port on 127.0.0.1, found by listening once and letting go. */
  async function freePort(): Promise<number> {
    const { server, port } = await listen(() => undefined);
    await closeServer(server);

    return port;
  }

  /** Whether something accepts a TCP connection on `port` now. */
  async function accepts(port: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const probe = netConnect({ host: "127.0.0.1", port });
      probe.once("connect", () => {
        probe.destroy();
        resolve(true);
      });
      probe.once("error", () => {
        resolve(false);
      });
    });
  }

  /** Waits until `accepts` gives `wanted` for `port`: the bridge has bound it, or let it go. */
  async function until(port: number, wanted: boolean): Promise<void> {
    if ((await accepts(port)) === wanted) return;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, POLL_MS);
    });
    await until(port, wanted);
  }

  it("listens on the port while the process's bridge is open and carries a connection to the process's listener, both ways", async () => {
    const bridgeFront = await agentFront();
    const port = await freePort();
    const inside = new EventEmitter();
    const received: string[] = [];
    const close = bridgePort(
      `ws://127.0.0.1:${String(bridgeFront)}/loopback/${String(port)}`,
      () => ({
        on: (event: "data" | "end", listener: (chunk: Uint8Array) => void) =>
          inside.on(event, listener),
        write: (chunk: Uint8Array) => {
          received.push(new TextDecoder().decode(chunk));
          inside.emit(
            "data",
            new TextEncoder().encode("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok"),
          );
          inside.emit("end", new Uint8Array());
        },
        end: () => undefined,
      }),
    );
    stops.push(close);
    await until(port, true);
    const reply = await call({ port, path: "/callback?code=abc" });

    expect(received.join("")).toContain("GET /callback?code=abc HTTP/1.1");
    expect(reply).toMatchObject({ status: 200, body: "ok" });
  });

  it("refuses a bridge from a page of another origin and one to a privileged port", async () => {
    const bridgeFront = await agentFront();

    expect(
      (await upgradeAnswer(bridgeFront, "/loopback/45999", { origin: "https://evil.example" }))
        .status,
    ).toBe(403);
    expect((await upgradeAnswer(bridgeFront, "/loopback/80")).status).toBe(403);
  });

  it("stops listening once the bridge closes", async () => {
    const bridgeFront = await agentFront();
    const port = await freePort();
    const close = bridgePort(
      `ws://127.0.0.1:${String(bridgeFront)}/loopback/${String(port)}`,
      () => undefined,
    );
    await until(port, true);
    close();
    await until(port, false);
  });
});
