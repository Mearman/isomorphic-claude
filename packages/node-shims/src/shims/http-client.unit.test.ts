import {
  createServer,
  type IncomingMessage as NodeIncoming,
  type Server,
  type ServerResponse,
} from "node:http";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import type { ClientRequest, IncomingMessage } from "./http-client.ts";
import { http, https } from "./netstubs.ts";
import { Readable } from "./stream.ts";

/** What the test server saw of one request. */
interface Seen {
  method: string | undefined;
  url: string | undefined;
  headers: NodeIncoming["headers"];
  body: string;
}

const servers: Server[] = [];

afterEach(async () => {
  globalThis.__NODE_HTTP_FETCH = undefined;
  await Promise.all(
    servers.splice(0).map(
      async (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => {
            resolve();
          });
        }),
    ),
  );
});

/** Starts a loopback server that records each request and answers it with `answer`, and returns its port and what it saw. */
async function serve(
  answer: (request: NodeIncoming, response: ServerResponse) => void,
): Promise<{ port: number; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    request.on("end", () => {
      seen.push({
        method: request.method,
        url: request.url,
        headers: request.headers,
        body: Buffer.concat(chunks).toString(),
      });
      answer(request, response);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("the server has no port");

  return { port: address.port, seen };
}

/** The status, headers and body text of a reply, read to its end. */
async function readReply(
  request: ClientRequest,
): Promise<{ message: IncomingMessage; body: string }> {
  return new Promise((resolve, reject) => {
    request.on("error", reject);
    request.on("response", (message: IncomingMessage) => {
      const chunks: Uint8Array[] = [];
      message.on("data", (chunk: Uint8Array) => {
        chunks.push(chunk);
      });
      message.on("end", () => {
        resolve({ message, body: Buffer.concat(chunks).toString() });
      });
    });
  });
}

/** The first error a request emits. */
async function errorOf(request: ClientRequest): Promise<Error & { code?: unknown }> {
  return new Promise((resolve) => {
    request.on("error", resolve);
  });
}

describe("http.request and https.request on fetch", () => {
  it("sends the method, path, headers and written body, and streams the reply to the callback", async () => {
    const { port, seen } = await serve((_request, response) => {
      response.writeHead(201, { "content-type": "application/json", "x-reply": "yes" });
      response.end('{"ok":true}');
    });
    let called = false;
    const request = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: "/v1/logs?x=1",
        method: "post",
        headers: { "content-type": "application/json", "x-probe": "from-shim" },
        agent: new http.Agent({ keepAlive: true }),
      },
      () => {
        called = true;
      },
    );
    request.write('{"a":');
    request.end("1}");
    const { message, body } = await readReply(request);
    expect(called).toBe(true);
    expect(seen).toMatchObject([
      {
        method: "POST",
        url: "/v1/logs?x=1",
        headers: { "content-type": "application/json", "x-probe": "from-shim" },
        body: '{"a":1}',
      },
    ]);
    expect(message.statusCode).toBe(201);
    expect(message.statusMessage).toBe("Created");
    expect(message.headers["x-reply"]).toBe("yes");
    expect(message.complete).toBe(true);
    expect(body).toBe('{"ok":true}');
  });

  it("sends a body piped into it, as the OpenTelemetry exporters do", async () => {
    const { port, seen } = await serve((_request, response) => {
      response.end();
    });
    const request = http.request({
      hostname: "127.0.0.1",
      port,
      path: "/v1/metrics",
      method: "POST",
    });
    request.setHeader("Content-Type", "application/x-protobuf");
    const source = new Readable();
    source.push(Buffer.from([1, 2, 3]));
    source.push(null);
    source.pipe(request);
    const { message } = await readReply(request);
    expect(message.statusCode).toBe(200);
    expect(seen[0]?.headers["content-type"]).toBe("application/x-protobuf");
    expect(Buffer.from(seen[0]?.body ?? "").length).toBe(3);
  });

  it("takes a URL with options over it, and builds basic authorization from its user", async () => {
    const { port, seen } = await serve((_request, response) => {
      response.end("hi");
    });
    const request = http.get(`http://user:pa%20ss@127.0.0.1:${String(port)}/path?q=1`, {
      headers: { accept: "text/plain" },
    });
    const { body } = await readReply(request);
    expect(body).toBe("hi");
    expect(seen[0]?.url).toBe("/path?q=1");
    expect(seen[0]?.headers.authorization).toBe(
      `Basic ${Buffer.from("user:pa ss").toString("base64")}`,
    );
  });

  it("reports a decoded body without the encoding headers, so a client does not decode it twice", async () => {
    const text = "compressed reply ".repeat(20);
    const { port } = await serve((_request, response) => {
      const bytes = gzipSync(text);
      response.writeHead(200, {
        "content-encoding": "gzip",
        "content-length": String(bytes.length),
      });
      response.end(bytes);
    });
    const { message, body } = await readReply(http.get(`http://127.0.0.1:${String(port)}/`));
    expect(body).toBe(text);
    expect(message.headers["content-encoding"]).toBeUndefined();
    expect(message.headers["content-length"]).toBeUndefined();
  });

  it("reports a redirect as the reply it is, never following it", async () => {
    const { port, seen } = await serve((_request, response) => {
      response.writeHead(302, { location: "/elsewhere" });
      response.end();
    });
    const { message } = await readReply(http.get({ hostname: "127.0.0.1", port, path: "/from" }));
    expect(message.statusCode).toBe(302);
    expect(message.headers["location"]).toBe("/elsewhere");
    expect(seen.map((one) => one.url)).toEqual(["/from"]);
  });

  it("emits timeout while no reply arrives, and destroy then aborts the request with close", async () => {
    const { port } = await serve(() => {
      // Never answers.
    });
    const request = http.get({ hostname: "127.0.0.1", port, path: "/" });
    await new Promise<void>((resolve) => {
      request.setTimeout(50, resolve);
    });
    const closed = new Promise<void>((resolve) => {
      request.on("close", resolve);
    });
    request.destroy();
    await closed;
    expect(request.destroyed).toBe(true);
  });

  it("fails a request that nothing answers with ECONNRESET, and a socket path with ENOENT", async () => {
    const { port } = await serve(() => undefined);
    await new Promise<void>((resolve) => {
      servers[0]?.close(() => {
        resolve();
      });
    });
    const refused = await errorOf(http.get({ hostname: "127.0.0.1", port, path: "/" }));
    expect(refused.code).toBe("ECONNRESET");
    const socketPath = await errorOf(http.get({ socketPath: "/no/such.sock", path: "/" }));
    expect(socketPath).toMatchObject({ code: "ENOENT", message: "connect ENOENT /no/such.sock" });
  });

  it("reaches a server the process listens with over its loopback, at a port and at a socket path, never by fetch", async () => {
    globalThis.__NODE_HTTP_FETCH = async () => Promise.reject(new Error("sent by fetch"));
    const seen: string[] = [];
    const server = http.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
      });
      request.on("end", () => {
        seen.push(`${request.method} ${request.url} ${Buffer.concat(chunks).toString()}`);
        response.writeHead(201, { "x-reply": "loopback" });
        response.end("from the process");
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(43_219, "127.0.0.1", resolve);
    });
    try {
      const posted = http.request({
        hostname: "127.0.0.1",
        port: 43_219,
        path: "/callback?code=c",
        method: "POST",
      });
      posted.end("body");
      const { message, body } = await readReply(posted);
      expect(message.statusCode).toBe(201);
      expect(message.headers["x-reply"]).toBe("loopback");
      expect(body).toBe("from the process");
      expect(seen).toEqual(["POST /callback?code=c body"]);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
    const pathServer = http.createServer((_request, response) => {
      response.end("by path");
    });
    await new Promise<void>((resolve) => {
      pathServer.listen("/run/probe-http.sock", resolve);
    });
    try {
      const { body } = await readReply(http.get({ socketPath: "/run/probe-http.sock", path: "/" }));
      expect(body).toBe("by path");
    } finally {
      await new Promise<void>((resolve) => {
        pathServer.close(() => {
          resolve();
        });
      });
    }
  });

  it("emits socket with a socket that connects as a new one does, and a client that sends only once it has connected is answered", async () => {
    const { port } = await serve((_request, response) => {
      response.end("after connect");
    });
    const request = https.request({ protocol: "http:", hostname: "127.0.0.1", port, path: "/" });
    const events: string[] = [];
    const socket = await new Promise<{
      connecting: boolean;
      setKeepAlive: (on: boolean, ms: number) => unknown;
      once: (event: string, listener: () => void) => unknown;
    }>((resolve) => {
      request.on("socket", resolve);
    });
    expect(socket.connecting).toBe(true);
    expect(socket.setKeepAlive(true, 60_000)).toBe(socket);
    socket.once("secureConnect", () => {
      events.push("secureConnect");
    });
    socket.once("connect", () => {
      events.push("connect");
      request.end();
    });
    const { body } = await readReply(request);
    expect(body).toBe("after connect");
    expect(socket.connecting).toBe(false);
    expect(events).toEqual(["connect"]);
  });

  it("sends with the host's fetch for Node's client when one is installed, with the https protocol of https", async () => {
    const asked: string[] = [];
    globalThis.__NODE_HTTP_FETCH = async (input) => {
      asked.push(input instanceof Request ? input.url : String(input));

      return Promise.resolve(new Response("relayed", { status: 200 }));
    };
    const { body } = await readReply(
      https.get({ hostname: "api.example.test", path: "/api/web/domain_info?domain=x" }),
    );
    expect(body).toBe("relayed");
    expect(asked).toEqual(["https://api.example.test/api/web/domain_info?domain=x"]);
  });
});
