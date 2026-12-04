import { afterEach, describe, expect, it } from "vitest";
import type { LoopbackSocket } from "./loopback.ts";
import { http, net } from "./netstubs.ts";
import type { Duplex } from "./stream.ts";

/** What a stream gives until it ends, as text. */
async function readAll(socket: Readonly<Duplex>): Promise<string> {
  return new Promise((resolve) => {
    let text = "";
    socket.on("data", (chunk: Uint8Array) => {
      text += new TextDecoder().decode(chunk);
    });
    socket.on("end", () => {
      resolve(text);
    });
  });
}

/** Resolves once `server` listens, with the port it holds. */
async function listening(
  server: Readonly<{ listen: (...args: readonly unknown[]) => unknown; address: () => unknown }>,
  ...args: readonly unknown[]
): Promise<number> {
  await new Promise<void>((resolve) => {
    server.listen(...args, resolve);
  });
  const address = server.address();

  return typeof address === "object" && address !== null ? Number(Reflect.get(address, "port")) : 0;
}

const closing: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(closing.splice(0).map(async (close) => close()));
  globalThis.__LOOPBACK_EXPOSE = undefined;
});

/** A server closed after the test. */
function closedLater<T extends { close: (done?: () => void) => unknown }>(server: T): T {
  closing.push(
    async () =>
      new Promise<void>((resolve) => {
        server.close(resolve);
      }),
  );

  return server;
}

describe("the loopback", () => {
  it("connects a client to the server listening on its port, under any loopback name, and carries bytes both ways", async () => {
    const server = closedLater(
      net.createServer((socket: LoopbackSocket) => {
        socket.on("data", (chunk: Uint8Array) => {
          socket.end(`echo ${new TextDecoder().decode(chunk)}`);
        });
      }),
    );
    const port = await listening(server, 45_123, "127.0.0.1");
    const replies = await Promise.all(
      ["127.0.0.1", "localhost", "::1"].map(async (host) => {
        const client = net.connect(port, host);
        await new Promise<void>((resolve) => {
          client.once("connect", resolve);
        });
        client.write(host);

        return readAll(client);
      }),
    );

    expect(replies).toEqual(["echo 127.0.0.1", "echo localhost", "echo ::1"]);
  });

  it("connects to a server on a socket path, and refuses a host that is not the loopback", async () => {
    const server = closedLater(
      net.createServer((socket: LoopbackSocket) => {
        socket.end("hi");
      }),
    );
    server.listen("/tmp/inbox.sock");
    const client = net.createConnection({ path: "/tmp/inbox.sock" });

    expect(await readAll(client)).toBe("hi");
    const refused = await new Promise<unknown>((resolve) => {
      net.connect({ port: 45_124, host: "10.0.0.1" }).on("error", resolve);
    });
    expect(refused).toMatchObject({ code: "ECONNREFUSED" });
  });

  it("hands out a free port for port 0, and refuses a second server on a port in use", async () => {
    const first = closedLater(net.createServer());
    const port = await listening(first, 0);
    const second = net.createServer();
    const error = await new Promise<unknown>((resolve) => {
      second.on("error", resolve);
      second.listen(port);
    });

    expect(port).toBeGreaterThanOrEqual(49_152);
    expect(error).toMatchObject({ code: "EADDRINUSE" });
  });

  it("tells the host of a listening port and of its close, with the way to connect to it", async () => {
    const told: string[] = [];
    let connect: (() => LoopbackSocket | undefined) | undefined;
    globalThis.__LOOPBACK_EXPOSE = (port, open) => {
      told.push(`open ${String(port)}`);
      connect = open;

      return () => {
        told.push(`closed ${String(port)}`);
      };
    };
    const server = net.createServer((socket: LoopbackSocket) => {
      socket.end("from inside");
    });
    const port = await listening(server, 45_125);
    const outside = connect?.();
    if (outside === undefined) throw new Error("the host was given no way to connect");

    expect(await readAll(outside)).toBe("from inside");
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
    expect(told).toEqual([`open ${String(port)}`, `closed ${String(port)}`]);
    expect(connect?.()).toBeUndefined();
  });
});

describe("http.createServer on the loopback", () => {
  /** Sends `request` to the server on `port` and reads the whole response. */
  async function exchange(port: number, request: string): Promise<string> {
    const client = net.connect(port);
    client.write(request);

    return readAll(client);
  }

  it("reads a request's line and headers, and writes a response with its length", async () => {
    const seen: string[] = [];
    const server = closedLater(
      http.createServer((request, response) => {
        seen.push(`${request.method} ${request.url} ${request.headers["host"] ?? ""}`);
        response.writeHead(200, { "content-type": "text/plain" });
        response.end("signed in");
      }),
    );
    const port = await listening(server, 45_126);
    const reply = await exchange(
      port,
      "GET /callback?code=abc&state=xyz HTTP/1.1\r\nHost: localhost:45126\r\n\r\n",
    );

    expect(seen).toEqual(["GET /callback?code=abc&state=xyz localhost:45126"]);
    expect(reply).toBe(
      "HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\nContent-Length: 9\r\nConnection: close\r\n\r\nsigned in",
    );
  });

  it("reads a body by its length and by chunks, and sends a body written before the end in chunks", async () => {
    const bodies: string[] = [];
    const server = closedLater(
      http.createServer((request, response) => {
        let body = "";
        request.on("data", (chunk: Uint8Array) => {
          body += new TextDecoder().decode(chunk);
        });
        request.on("end", () => {
          bodies.push(body);
          response.write("part,");
          response.end("rest");
        });
      }),
    );
    const port = await listening(server, 45_127);
    const byLength = await exchange(
      port,
      "POST /token HTTP/1.1\r\nContent-Length: 11\r\n\r\ngrant=code&",
    );
    await exchange(
      port,
      "POST /token HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n2\r\nde\r\n0\r\n\r\n",
    );

    expect(bodies).toEqual(["grant=code&", "abcde"]);
    expect(byLength).toContain("Transfer-Encoding: chunked\r\n");
    expect(byLength.endsWith("5\r\npart,\r\n4\r\nrest\r\n0\r\n\r\n")).toBe(true);
  });
});
