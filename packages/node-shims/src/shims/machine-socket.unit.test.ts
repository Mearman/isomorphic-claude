import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer as createNetServer, type Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createNodeProvider } from "provider-node/node-provider.ts";
import { openMachineSocket } from "./machine-socket.ts";
import type { Duplex } from "./stream.ts";

/** Collects UTF-8 output written to a duplex socket until it ends. */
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

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** Starts a TCP echo server on loopback and returns its port. */
async function startEchoServer(): Promise<{ port: number; server: NetServer }> {
  const server = createNetServer((socket) => {
    socket.on("data", (chunk) => {
      socket.write(chunk);
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  cleanups.push(() => {
    server.close();
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("server has no port");

  return { port: address.port, server };
}

/** A node provider with its network capability enabled, cleaned up after the test. */
function machineNet() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "machine-socket-")));
  const provider = createNodeProvider({ root, allowNetwork: true });
  cleanups.push(() => {
    provider.endConnection();
    rmSync(root, { recursive: true, force: true });
  });

  return provider.async.net;
}

describe("openMachineSocket", () => {
  it("connects over TCP, exchanges bytes both ways and closes cleanly on end", async () => {
    const { port } = await startEchoServer();
    const socket = openMachineSocket(machineNet(), { kind: "tcp", host: "127.0.0.1", port });
    const events: string[] = [];
    socket.on("connect", () => events.push("connect"));
    socket.on("ready", () => events.push("ready"));
    socket.write("hello ");
    socket.end("machine");

    const received = await readSocketText(socket);

    expect(received).toBe("hello machine");
    expect(events).toEqual(["connect", "ready"]);
  });

  it("emits an error with ECONNREFUSED and close with hadError when nothing listens", async () => {
    const { port, server } = await startEchoServer();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
    const socket = openMachineSocket(machineNet(), { kind: "tcp", host: "127.0.0.1", port });
    const result = await new Promise<{ code?: unknown; hadError?: boolean }>((resolve) => {
      let code: unknown;
      socket.on("error", (error: Error) => {
        code = Reflect.get(error, "code");
      });
      socket.on("close", (hadError: boolean) => {
        resolve({ code, hadError });
      });
    });

    expect(result).toEqual({ code: "ECONNREFUSED", hadError: true });
  });

  it("connects to a Unix domain socket on the machine", async () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "machine-unix-")));
    cleanups.push(() => {
      rmSync(dir, { recursive: true, force: true });
    });
    const socketPath = path.join(dir, "echo.sock");
    const server = createNetServer((conn) => {
      conn.on("data", (chunk: Buffer) => {
        conn.end(Buffer.concat([Buffer.from("unix:"), chunk]));
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(socketPath, resolve);
    });
    cleanups.push(() => {
      server.close();
    });

    const socket = openMachineSocket(machineNet(), { kind: "unix", path: socketPath });
    socket.end("ping");
    const reply = await readSocketText(socket);

    expect(reply).toBe("unix:ping");
  });

  it("flushes queued writes before closing when destroySoon is called", async () => {
    const receivedByServer: string[] = [];
    const serverDone = new Promise<void>((resolve) => {
      const server = createNetServer((conn) => {
        const chunks: Buffer[] = [];
        conn.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
        });
        conn.on("end", () => {
          receivedByServer.push(Buffer.concat(chunks).toString("utf8"));
          resolve();
        });
      });
      cleanups.push(() => {
        server.close();
      });
      void new Promise<void>((ready) => {
        server.listen(0, "127.0.0.1", ready);
      }).then(() => {
        const address = server.address();
        if (address === null || typeof address === "string") return;
        const socket = openMachineSocket(machineNet(), {
          kind: "tcp",
          host: "127.0.0.1",
          port: address.port,
        });
        socket.write("flushed-before-destroy");
        socket.destroySoon();
      });
    });

    await serverDone;
    expect(receivedByServer).toEqual(["flushed-before-destroy"]);
  });
});
