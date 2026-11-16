import http from "node:http";
import type { IncomingHttpHeaders } from "node:http";
import { text } from "node:stream/consumers";
import { afterEach, describe, expect, it } from "vitest";
import { call, closeServer, listenOnFreePort } from "isomorphic-claude-code/testing/http-client.ts";
import { gatewayTarget, isGatewayUrl, proxyToGateway, refuse } from "./proxy.ts";

const open: http.Server[] = [];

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
