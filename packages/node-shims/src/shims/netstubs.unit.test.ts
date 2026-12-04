import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import net_ from "node:net";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import tls_ from "node:tls";
import { describe, expect, it } from "vitest";
import { crc32 as nodeCrc32 } from "node:zlib";
import { createNodeProvider } from "provider-node/node-provider.ts";
import { dns, http, http2, https, net, registry, tls, v8, zlib } from "./netstubs.ts";
import { currentProvider, installProvider } from "./provider.ts";
import type { Duplex } from "./stream.ts";

/** What a failed connect attempt reports on its first "error" event. */
interface Failure {
  code: unknown;
  syscall: unknown;
  address: unknown;
  port: unknown;
  message: unknown;
}

/** The failure of a connection attempt, read from the "error" event of either implementation's socket. */
async function failureOf(
  socket: Readonly<{
    on: (event: "error", listener: (error: Error) => void) => unknown;
  }>,
): Promise<Failure> {
  return new Promise((resolve) => {
    socket.on("error", (error) => {
      resolve({
        code: Reflect.get(error, "code"),
        syscall: Reflect.get(error, "syscall"),
        address: Reflect.get(error, "address"),
        port: Reflect.get(error, "port") ?? null,
        message: error.message,
      });
    });
  });
}

describe("net.connect failure semantics", () => {
  it("fails a socket path as Node does for a path nothing listens on", async () => {
    const path = "/nonexistent-shim.sock";
    expect(await failureOf(net.connect(path))).toEqual(await failureOf(net_.connect(path)));
  });

  it("fails a port nothing listens on with ECONNREFUSED, as Node does", async () => {
    const shim = await failureOf(net.connect(1, "127.0.0.1"));
    const real = await failureOf(net_.connect(1, "127.0.0.1"));
    expect(shim).toEqual(real);
  });

  it("reads the target from an options object, from createConnection and from Socket.connect", async () => {
    expect(await failureOf(net.connect({ port: 9, host: "10.0.0.1" }))).toMatchObject({
      code: "ECONNREFUSED",
      address: "10.0.0.1",
      port: 9,
      message: "connect ECONNREFUSED 10.0.0.1:9",
    });
    expect(await failureOf(net.createConnection({ path: "/x.sock" }))).toMatchObject({
      code: "ENOENT",
      address: "/x.sock",
      port: null,
    });
    expect(await failureOf(new net.Socket().connect(7))).toMatchObject({
      code: "ECONNREFUSED",
      address: "127.0.0.1",
      port: 7,
    });
  });

  it("emits error and then close with the had-error flag, and runs no connect listener", async () => {
    const socket = net.connect(1);
    const events: unknown[] = [];
    socket.on("connect", () => events.push("connect"));
    socket.on("error", () => events.push("error"));
    await new Promise<void>((resolve) => {
      socket.on("close", (hadError: unknown) => {
        events.push(["close", hadError]);
        resolve();
      });
    });
    expect(events).toEqual(["error", ["close", true]]);
  });

  it("supports the socket option setters as chainable no-ops", () => {
    const socket = new net.Socket();
    expect(socket.setNoDelay()).toBe(socket);
    expect(socket.setKeepAlive()).toBe(socket);
    expect(socket.setTimeout()).toBe(socket);
    expect(socket.unref()).toBe(socket);
    expect(socket.ref()).toBe(socket);
  });
});

describe("net helpers", () => {
  it("classifies IP addresses like Node for the common forms", () => {
    for (const value of ["127.0.0.1", "10.1.2.3", "::1", "fe80::1", "example.com", ""]) {
      expect(net.isIP(value)).toBe(net_.isIP(value));
      expect(net.isIPv4(value)).toBe(net_.isIPv4(value));
      expect(net.isIPv6(value)).toBe(net_.isIPv6(value));
    }
  });

  it("matches addresses, ranges and subnets in a block list as Node does", () => {
    const shim = new net.BlockList();
    const real = new net_.BlockList();
    for (const list of [shim, real]) {
      list.addAddress("1.2.3.4");
      list.addRange("10.0.0.5", "10.0.0.9");
      list.addSubnet("192.168.1.0", 24);
    }
    for (const address of [
      "1.2.3.4",
      "1.2.3.5",
      "10.0.0.4",
      "10.0.0.7",
      "10.0.0.10",
      "192.168.1.200",
      "192.168.2.1",
    ]) {
      expect(shim.check(address)).toBe(real.check(address));
    }
  });

  it("holds the defaults of a SocketAddress", () => {
    expect(new net.SocketAddress()).toMatchObject({
      address: "127.0.0.1",
      port: 0,
      family: "ipv4",
      flowlabel: 0,
    });
    expect(new net.SocketAddress({ port: 80 }).port).toBe(80);
  });
});

describe("servers", () => {
  it("reports listening on the next task, and close once it has stopped", async () => {
    const server = http.createServer();
    const events: string[] = [];
    server.on("listening", () => events.push("listening"));
    await new Promise<void>((resolve) => {
      expect(
        server.listen(8080, () => {
          resolve();
        }),
      ).toBe(server);
    });
    expect(events).toEqual(["listening"]);
    expect(server.listening).toBe(true);
    expect(server.address()).toEqual({ address: "127.0.0.1", family: "IPv4", port: 8080 });
    await new Promise<void>((resolve) => {
      server.on("close", () => events.push("close"));
      server.close(() => {
        resolve();
      });
    });
    expect(events).toEqual(["listening", "close"]);
    expect(server.listening).toBe(false);
  });

  it("reports a path as the address of a server listening on a path", () => {
    const server = net.createServer();
    server.listen("/some.sock");
    expect(server.address()).toBe("/some.sock");
    expect(
      server.getConnections((error, count) => {
        expect([error, count]).toEqual([null, 0]);
      }),
    ).toBe(server);
  });
});

describe("http, https, tls, http2, dns, v8 and zlib", () => {
  it("keeps http and https separate objects with the shared status table", () => {
    expect(http).not.toBe(https);
    expect(http.Agent).toBe(https.Agent);
    expect(http.globalAgent).not.toBe(https.globalAgent);
    expect(http.STATUS_CODES[404]).toBe("Not Found");
    expect(http.METHODS).toContain("PATCH");
  });

  it("throws, naming the missing function, from the operations that need a socket", () => {
    expect(() => tls.connect()).toThrow("tls.connect is not available");
    expect(() => http2.connect()).toThrow("http2.connect is not available");
    expect(() => zlib.gzipSync()).toThrow("zlib.gzipSync is not available");
  });

  it("computes the CRC-32 Node computes, continued from an earlier one and over a view into a larger buffer", () => {
    const bytes = Buffer.from("--an event stream frame\u00e9--");
    const view = bytes.subarray(2, bytes.length - 2);
    expect(zlib.crc32(view)).toBe(nodeCrc32(view));
    expect(zlib.crc32("an event stream frame\u00e9")).toBe(
      nodeCrc32("an event stream frame\u00e9"),
    );
    expect(zlib.crc32(view, zlib.crc32("prelude"))).toBe(nodeCrc32(view, nodeCrc32("prelude")));
  });

  it("offers one placeholder trust root and the protocol version bounds", () => {
    expect(tls.rootCertificates).toHaveLength(1);
    expect(tls.rootCertificates[0]).toMatch(/^-----BEGIN CERTIFICATE-----/);
    expect(tls.DEFAULT_MIN_VERSION).toBe("TLSv1.2");
    expect(tls.TLSSocket).toBe(net.Socket);
  });

  it("fails every dns lookup with ENOTFOUND", async () => {
    const failure = await new Promise<unknown>((resolve) => {
      dns.lookup("example.test", (error: unknown) => {
        resolve(error);
      });
    });
    expect(failure).toMatchObject({ code: "ENOTFOUND" });
    await expect(dns.promises.lookup("example.test")).rejects.toMatchObject({ code: "ENOTFOUND" });
    expect(dns.getDefaultResultOrder()).toBe("verbatim");
  });

  it("round-trips v8 serialisation through JSON and reports a heap", () => {
    expect(v8.deserialize(v8.serialize({ a: [1, "b"] }))).toEqual({ a: [1, "b"] });
    expect(v8.getHeapStatistics().heap_size_limit).toBeGreaterThan(0);
  });

  it("compresses and decompresses asynchronously through the browser streams", async () => {
    const input = Buffer.from("hello hello hello");
    const roundTrip = async (
      compress: typeof zlib.gzip,
      decompress: typeof zlib.gunzip,
    ): Promise<[boolean | undefined, string | undefined]> => {
      const packed = await new Promise<Buffer | undefined>((resolve) => {
        compress(input, (error, result) => {
          expect(error).toBeNull();
          resolve(result);
        });
      });
      const unpacked = await new Promise<Buffer | undefined>((resolve) => {
        decompress(packed ?? Buffer.alloc(0), {}, (error, result) => {
          expect(error).toBeNull();
          resolve(result);
        });
      });

      return [packed?.equals(input), unpacked?.toString()];
    };
    const results = await Promise.all([
      roundTrip(zlib.gzip, zlib.gunzip),
      roundTrip(zlib.deflate, zlib.inflate),
      roundTrip(zlib.deflateRaw, zlib.inflateRaw),
    ]);
    expect(results).toEqual(Array.from({ length: 3 }, () => [false, "hello hello hello"]));
  });

  it("reports an error to a decompression callback for data that is not compressed", async () => {
    const error = await new Promise<Error | null>((resolve) => {
      zlib.gunzip(Buffer.from("plain"), (failure) => {
        resolve(failure);
      });
    });
    expect(error).toBeInstanceOf(Error);
  });

  it("answers brotli with an error at once and requires a callback", () => {
    let seen: Error | null = null;
    zlib.brotliCompress(Buffer.alloc(1), (error) => {
      seen = error;
    });
    expect(seen).toEqual(new Error("brotli is not available in the browser shim"));
    expect(() => {
      Reflect.apply(zlib.gzip, undefined, [Buffer.alloc(1)]);
    }).toThrow(TypeError);
  });

  it("lists every stub module in the registry", () => {
    expect(Object.keys(registry).sort()).toEqual([
      "dns",
      "http",
      "http2",
      "https",
      "net",
      "tls",
      "v8",
      "zlib",
    ]);
    expect(registry.net).toBe(net);
  });
});

describe("http.Agent", () => {
  it("has the methods a caller binds or extends, its connection failing as net's does", async () => {
    const agent = new http.Agent({ keepAlive: true });
    const createConnection = agent.createConnection.bind(agent);
    expect(agent.getName({ host: "api.example.test", port: 443 })).toBe("api.example.test:443:");
    expect(agent.keepSocketAlive()).toBe(true);
    const failure = await new Promise<{ code?: unknown }>((resolve) => {
      createConnection({ host: "127.0.0.1", port: 1 }).on("error", resolve);
    });
    expect(failure.code).toBe("ECONNREFUSED");
  });
});

/** Collects UTF-8 output written to a readable/duplex socket until it ends. */
async function readSocketText(socket: Readonly<Duplex>): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    socket.on("error", reject);
    socket.on("data", (chunk: Uint8Array) => {
      chunks.push(Buffer.from(chunk));
    });
    socket.on("end", () => {
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
  });
}

describe("net.connect through a provider with network access", () => {
  it("reaches a real TCP listener on loopback when hostInfo().network is true", async () => {
    const server = net_.createServer((conn) => {
      conn.on("data", (chunk: Buffer) => {
        conn.end(Buffer.concat([Buffer.from("reply:"), chunk]));
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("server has no port");
    const root = realpathSync(mkdtempSync(nodePath.join(tmpdir(), "netstubs-machine-")));
    const nodeProvider = createNodeProvider({ root, allowNetwork: true });
    const previous = currentProvider();
    installProvider({ sync: nodeProvider.sync, async: nodeProvider.async });
    try {
      const socket = net.connect(address.port, "127.0.0.1");
      socket.end("ping");
      expect(await readSocketText(socket)).toBe("reply:ping");
    } finally {
      installProvider(previous);
      nodeProvider.endConnection();
      server.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("connects via http.Agent.createConnection and tls.connect when network access is allowed, and refuses tls.connect without it", async () => {
    expect(() => tls.connect({ port: 443, host: "example.test" })).toThrow(
      /tls\.connect is not available/u,
    );

    const root = realpathSync(mkdtempSync(nodePath.join(tmpdir(), "netstubs-tls-")));
    const openssl = (...args: readonly string[]): void => {
      const result = spawnSync("openssl", args, { cwd: root, encoding: "utf8" });
      if (result.status !== 0) throw new Error(`openssl ${args[0] ?? ""}: ${result.stderr}`);
    };
    writeFileSync(nodePath.join(root, "server.ext"), "subjectAltName=IP:127.0.0.1\n");
    openssl(
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      "cert.key",
      "-out",
      "cert.pem",
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
    );
    const cert = readFileSync(nodePath.join(root, "cert.pem"), "utf8");
    const key = readFileSync(nodePath.join(root, "cert.key"), "utf8");

    const tcpServer = net_.createServer((conn) => {
      conn.on("data", (chunk: Buffer) => {
        conn.end(Buffer.concat([Buffer.from("agent:"), chunk]));
      });
    });
    const tlsServer = tls_.createServer({ cert, key }, (conn) => {
      conn.on("data", (chunk: Buffer) => {
        conn.end(Buffer.concat([Buffer.from("tls:"), chunk]));
      });
    });
    await Promise.all([
      new Promise<void>((resolve) => {
        tcpServer.listen(0, "127.0.0.1", resolve);
      }),
      new Promise<void>((resolve) => {
        tlsServer.listen(0, "127.0.0.1", resolve);
      }),
    ]);
    const tcpAddr = tcpServer.address();
    const tlsAddr = tlsServer.address();
    if (
      tcpAddr === null ||
      typeof tcpAddr === "string" ||
      tlsAddr === null ||
      typeof tlsAddr === "string"
    ) {
      throw new Error("server has no port");
    }

    const nodeProvider = createNodeProvider({ root, allowNetwork: true });
    const previous = currentProvider();
    installProvider({ sync: nodeProvider.sync, async: nodeProvider.async });

    try {
      const agentSocket = new http.Agent().createConnection({
        host: "127.0.0.1",
        port: tcpAddr.port,
      });
      agentSocket.end("hi");
      const tlsSocket = tls.connect({
        host: "127.0.0.1",
        port: tlsAddr.port,
        ca: cert,
      });
      tlsSocket.end("secret");

      expect(await readSocketText(agentSocket)).toBe("agent:hi");
      expect(await readSocketText(tlsSocket)).toBe("tls:secret");
    } finally {
      installProvider(previous);
      nodeProvider.endConnection();
      tcpServer.close();
      tlsServer.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
