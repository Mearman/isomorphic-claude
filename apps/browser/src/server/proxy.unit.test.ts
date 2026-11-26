import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import http from "node:http";
import type { IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { afterEach, describe, expect, it } from "vitest";
import { call, closeServer, listenOnFreePort } from "claude-runtime/testing/http-client.ts";
import { isProviderError } from "providers-contract/errors.ts";
import { createRemoteProvider } from "provider-remote/client.ts";
import { connect } from "provider-remote/websocket-transport.ts";
import { startSandboxAgent } from "sandbox-agent/src/agent.ts";
import {
  AGENT_REFUSAL,
  agentTarget,
  anthropicPath,
  gatewayTarget,
  handleUpgrade,
  isAgentUrl,
  isAnthropicUrl,
  isGatewayUrl,
  isRelayableTarget,
  isSameOrigin,
  proxyToAnthropic,
  proxyToGateway,
  refuse,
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

describe("the Anthropic relay", () => {
  /** A front server that relays every `/anthropic` request to the server on `upstreamPort`. */
  async function anthropicFront(upstreamPort: number): Promise<number> {
    const { port } = await listen((request, response) => {
      const path = anthropicPath(request.url ?? "");
      if (path === undefined) refuse(response);
      else {
        proxyToAnthropic(
          request,
          response,
          new URL(`http://127.0.0.1:${String(upstreamPort)}`),
          path,
        );
      }
    });

    return port;
  }

  it("names its own urls and the path to ask for", () => {
    expect(isAnthropicUrl("/anthropic/v1/messages")).toBe(true);
    expect(isAnthropicUrl("/anthropic")).toBe(true);
    expect(isAnthropicUrl("/anthropic?x=1")).toBe(true);
    expect(isAnthropicUrl("/anthropic-evil/v1")).toBe(false);
    expect(isAnthropicUrl("/gw/8080")).toBe(false);
    expect(anthropicPath("/anthropic/v1/messages?beta=true")).toBe("/v1/messages?beta=true");
    expect(anthropicPath("/anthropic?x=1")).toBe("/?x=1");
    expect(anthropicPath("/anthropic")).toBeUndefined();
  });

  it("passes the key and the body on, drops the browser's origin, referer, cookie and sec headers, and always asks the fixed upstream", async () => {
    let seen: IncomingHttpHeaders = {};
    let seenUrl = "";
    let seenBody = "";
    const upstream = await listen((request, response) => {
      seen = request.headers;
      seenUrl = request.url ?? "";
      void text(request).then((body) => {
        seenBody = body;
        response.writeHead(200, { "content-type": "text/plain" });
        response.end("ok");
      });
    });
    const port = await anthropicFront(upstream.port);
    const reply = await new Promise<string>((resolve, reject) => {
      const outgoing = http.request(
        {
          host: "127.0.0.1",
          port,
          path: "/anthropic/v1/messages",
          method: "POST",
          headers: {
            "x-api-key": "canary-key",
            authorization: "Bearer canary-token",
            origin: "http://127.0.0.1:5173",
            referer: "http://127.0.0.1:5173/",
            cookie: "a=b",
            "sec-fetch-mode": "cors",
            "x-forwarded-for": "1.2.3.4",
          },
        },
        (incoming) => {
          void text(incoming).then(resolve, reject);
        },
      );
      outgoing.on("error", reject);
      outgoing.end('{"model":"m"}');
    });

    expect(reply).toBe("ok");
    expect(seenUrl).toBe("/v1/messages");
    expect(seenBody).toBe('{"model":"m"}');
    expect(seen["x-api-key"]).toBe("canary-key");
    expect(seen.authorization).toBe("Bearer canary-token");
    expect(seen.host).toBe(`127.0.0.1:${String(upstream.port)}`);
    for (const name of ["origin", "referer", "cookie", "sec-fetch-mode", "x-forwarded-for"]) {
      expect(seen[name]).toBeUndefined();
    }
  });

  it("answers 502 with the reason when the upstream cannot be reached", async () => {
    const dead = await listen(() => undefined);
    const deadPort = dead.port;
    await closeServer(dead.server);
    const port = await anthropicFront(deadPort);
    const reply = await call({ port, path: "/anthropic/v1/messages" });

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

describe("isRelayableTarget", () => {
  const none = { hosts: [], anyHost: false };

  it.each([
    "https://api.anthropic.com/api/web/domain_info",
    "https://anthropic.com/",
    "https://platform.claude.com/v1/oauth/hello",
    "https://claude.ai/",
    "https://statsig.anthropic.com:8443/",
    "http://127.0.0.1:4318/v1/logs",
    "http://127.9.9.9:1024/",
    "http://localhost:65535/",
    "http://[::1]:8080/",
  ])("admits %s by default", (target) => {
    expect(isRelayableTarget(new URL(target), none, 18795)).toBe(true);
  });

  it.each([
    "https://evilanthropic.com/",
    "https://anthropic.com.example.test/",
    "https://example.com/",
    "http://10.0.0.1:8080/",
    "http://127.0.0.1/",
    "https://localhost/",
    "http://127.0.0.1:18795/",
  ])("refuses %s by default", (target) => {
    expect(isRelayableTarget(new URL(target), none, 18795)).toBe(false);
  });

  it("admits a listed host whatever its case, and any host when the policy allows that, never a privileged loopback port", () => {
    expect(
      isRelayableTarget(
        new URL("https://intake.example.test/"),
        { hosts: ["INTAKE.example.test"], anyHost: false },
        undefined,
      ),
    ).toBe(true);
    expect(
      isRelayableTarget(new URL("https://anything.test/"), { hosts: [], anyHost: true }, undefined),
    ).toBe(true);
    expect(
      isRelayableTarget(new URL("http://127.0.0.1:22/"), { hosts: [], anyHost: true }, undefined),
    ).toBe(false);
  });
});
