import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createNodeProvider } from "provider-node/node-provider.ts";
import { machineWebSocket, type MachineWebSocketConstructor } from "./machine-websocket.ts";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** Encodes a single unmasked server-to-client WebSocket frame. */
function serverFrame(opcode: number, payload: Uint8Array, fin = true): Buffer {
  const first = (fin ? 0x80 : 0) | (opcode & 0x0f);
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([first, payload.length]), payload]);
  }
  if (payload.length < 65_536) {
    const header = Buffer.alloc(4);
    header[0] = first;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);

    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header[0] = first;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(payload.length), 2);

  return Buffer.concat([header, payload]);
}

/** Decodes one masked client-to-server frame from `buffer`, returning the frame and leftover bytes, or undefined if incomplete. */
function decodeClientFrame(
  buffer: Buffer,
): { opcode: number; fin: boolean; payload: Buffer; rest: Buffer } | undefined {
  if (buffer.length < 2) return undefined;
  const b0 = buffer[0] ?? 0;
  const b1 = buffer[1] ?? 0;
  const fin = (b0 & 0x80) !== 0;
  const opcode = b0 & 0x0f;
  const masked = (b1 & 0x80) !== 0;
  let length = b1 & 0x7f;
  let offset = 2;
  if (length === 126) {
    if (buffer.length < offset + 2) return undefined;
    length = buffer.readUInt16BE(offset);
    offset += 2;
  } else if (length === 127) {
    if (buffer.length < offset + 8) return undefined;
    length = Number(buffer.readBigUInt64BE(offset));
    offset += 8;
  }
  const maskLen = masked ? 4 : 0;
  if (buffer.length < offset + maskLen + length) return undefined;
  const mask = masked ? buffer.subarray(offset, offset + 4) : undefined;
  offset += maskLen;
  const payload = Buffer.from(buffer.subarray(offset, offset + length));
  if (mask !== undefined) {
    for (let i = 0; i < payload.length; i += 1) {
      payload[i] = (payload[i] ?? 0) ^ (mask[i % 4] ?? 0);
    }
  }

  return { opcode, fin, payload, rest: buffer.subarray(offset + length) };
}

/** A minimal RFC 6455 test server on loopback that records upgrade headers and lets the test drive messages. */
async function startWsServer(
  onConnection: (
    socket: Duplex,
    request: IncomingMessage,
    send: (opcode: number, payload: Uint8Array, fin?: boolean) => void,
    onFrame: (listener: (opcode: number, payload: Buffer) => void) => void,
  ) => void,
  options: Readonly<{ protocol?: string; rejectStatus?: number; initialFrame?: Buffer }> = {},
): Promise<{ port: number; seenHeaders: IncomingMessage["headers"][] }> {
  const seenHeaders: IncomingMessage["headers"][] = [];
  const server = createServer();
  server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    seenHeaders.push(request.headers);
    if (options.rejectStatus !== undefined) {
      socket.end(`HTTP/1.1 ${String(options.rejectStatus)} Forbidden\r\n\r\n`);

      return;
    }
    const key = request.headers["sec-websocket-key"] ?? "";
    const accept = createHash("sha1")
      .update(key + WS_GUID)
      .digest("base64");
    const lines = [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      ...(options.protocol === undefined ? [] : [`Sec-WebSocket-Protocol: ${options.protocol}`]),
      "",
      "",
    ];
    socket.write(lines.join("\r\n"));
    if (options.initialFrame !== undefined) socket.write(options.initialFrame);

    let pending: Buffer = head;
    const listeners: ((opcode: number, payload: Buffer) => void)[] = [];
    const drain = (): void => {
      for (;;) {
        const frame = decodeClientFrame(pending);
        if (frame === undefined) break;
        pending = frame.rest;
        for (const listener of listeners) listener(frame.opcode, frame.payload);
      }
    };
    socket.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      drain();
    });
    const send = (opcode: number, payload: Uint8Array, fin = true): void => {
      socket.write(serverFrame(opcode, payload, fin));
    };
    onConnection(socket, request, send, (listener) => {
      listeners.push(listener);
      drain();
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("server has no port");

  return { port: address.port, seenHeaders };
}

/** A WebSocket constructor backed by a node provider with network enabled. */
function wsOnMachine(): MachineWebSocketConstructor {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "machine-ws-")));
  const provider = createNodeProvider({ root, allowNetwork: true });
  cleanups.push(() => {
    provider.endConnection();
    rmSync(root, { recursive: true, force: true });
  });

  return machineWebSocket(provider.async.net);
}

describe("machineWebSocket", () => {
  it("completes the handshake with custom headers and subprotocol, exchanges text and binary messages, and closes cleanly", async () => {
    const receivedByServer: { opcode: number; text: string }[] = [];
    const { port, seenHeaders } = await startWsServer(
      (_socket, _request, send, onFrame) => {
        onFrame((opcode, payload) => {
          receivedByServer.push({ opcode, text: payload.toString("utf8") });
          if (opcode === 0x1) {
            send(0x1, Buffer.from(`echo:${payload.toString("utf8")}`));
          } else if (opcode === 0x2) {
            send(0x2, payload);
          } else if (opcode === 0x8) {
            send(0x8, payload);
          }
        });
      },
      { protocol: "mcp" },
    );

    const WS = wsOnMachine();
    const socket = new WS(`ws://127.0.0.1:${String(port)}/ide?v=1`, {
      headers: { "x-claude-code-ide-authorization": "secret-token" },
      protocols: ["mcp"],
    });
    socket.binaryType = "arraybuffer";

    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => {
        resolve();
      });
      socket.addEventListener("error", () => {
        reject(new Error("socket failed to open"));
      });
    });

    expect(socket.readyState).toBe(WS.OPEN);
    expect(socket.protocol).toBe("mcp");
    expect(seenHeaders[0]?.["x-claude-code-ide-authorization"]).toBe("secret-token");
    expect(seenHeaders[0]?.["sec-websocket-protocol"]).toBe("mcp");

    const textReply = new Promise<string>((resolve) => {
      socket.addEventListener(
        "message",
        (event) => {
          resolve(String(event.data));
        },
        { once: true },
      );
    });
    socket.send('{"jsonrpc":"2.0","id":1,"method":"initialize"}');
    expect(await textReply).toBe('echo:{"jsonrpc":"2.0","id":1,"method":"initialize"}');

    const binaryReply = new Promise<Uint8Array>((resolve) => {
      socket.addEventListener(
        "message",
        (event) => {
          if (event.data instanceof ArrayBuffer) resolve(new Uint8Array(event.data));
        },
        { once: true },
      );
    });
    socket.send(new Uint8Array([1, 2, 3, 4]));
    expect([...(await binaryReply)]).toEqual([1, 2, 3, 4]);

    const closed = new Promise<{ code: number; reason: string; wasClean: boolean }>((resolve) => {
      socket.addEventListener("close", (event) => {
        resolve({
          code: event.code,
          reason: event.reason,
          wasClean: event.wasClean,
        });
      });
    });
    socket.close(1000, "done");
    expect(await closed).toEqual({ code: 1000, reason: "done", wasClean: true });
    expect(socket.readyState).toBe(WS.CLOSED);
    expect(receivedByServer.map((item) => item.opcode)).toEqual([0x1, 0x2, 0x8]);
  });

  it("reassembles fragmented frames, handles large payloads, answers ping with pong, and reads frames piggybacked on the 101 packet", async () => {
    const pongs: string[] = [];
    const large = "x".repeat(70_000);
    const { port } = await startWsServer(
      (_socket, _request, send, onFrame) => {
        send(0x9, Buffer.from("alive?"));
        send(0x1, Buffer.from("part-1-"), false);
        send(0x0, Buffer.from("part-2"), true);
        send(0x1, Buffer.from(large), true);
        onFrame((opcode, payload) => {
          if (opcode === 0xa) pongs.push(payload.toString("utf8"));
        });
      },
      { initialFrame: serverFrame(0x1, Buffer.from("immediate")) },
    );

    const WS = wsOnMachine();
    const socket = new WS(`ws://127.0.0.1:${String(port)}/`);
    const messages: string[] = [];
    await new Promise<void>((resolve, reject) => {
      socket.onerror = () => {
        reject(new Error("unexpected error"));
      };
      socket.onmessage = (event) => {
        messages.push(String(event.data));
        if (messages.length === 3) resolve();
      };
    });

    expect(messages).toEqual(["immediate", "part-1-part-2", large]);
    // Give the pong a moment to reach the server.
    await new Promise((resolve) => {
      setTimeout(resolve, 30);
    });
    expect(pongs).toEqual(["alive?"]);
    socket.close();
  });

  it("emits error and an unclean close when the server rejects the upgrade", async () => {
    const { port } = await startWsServer(() => undefined, { rejectStatus: 403 });
    const WS = wsOnMachine();
    const socket = new WS(`ws://127.0.0.1:${String(port)}/`);
    const events: string[] = [];
    const closeInfo = await new Promise<{ code: number; wasClean: boolean }>((resolve) => {
      socket.addEventListener("error", () => {
        events.push("error");
      });
      socket.addEventListener("close", (event) => {
        events.push("close");
        resolve({ code: event.code, wasClean: event.wasClean });
      });
    });

    expect(events).toEqual(["error", "close"]);
    expect(closeInfo).toEqual({ code: 1006, wasClean: false });
  });

  it("delivers messages sent right before close in FIFO order and echoes a server-initiated close", async () => {
    const receivedByServer: { opcode: number; text: string }[] = [];
    let markCloseEchoed: (() => void) | undefined;
    const serverSawCloseEcho = new Promise<void>((resolve) => {
      markCloseEchoed = resolve;
    });
    const { port } = await startWsServer((_socket, _request, send, onFrame) => {
      onFrame((opcode, payload) => {
        receivedByServer.push({ opcode, text: payload.toString("utf8") });
        if (opcode === 0x1 && payload.toString("utf8") === "last") {
          const closeBody = Buffer.alloc(2 + 2);
          closeBody.writeUInt16BE(1000, 0);
          closeBody.write("ok", 2, "utf8");
          send(0x8, closeBody);
        } else if (opcode === 0x8) {
          markCloseEchoed?.();
        }
      });
    });

    const WS = wsOnMachine();
    const socket = new WS(`ws://127.0.0.1:${String(port)}/`);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => {
        resolve();
      });
      socket.addEventListener("error", () => {
        reject(new Error("socket failed to open"));
      });
    });

    const closed = new Promise<{ code: number; reason: string; wasClean: boolean }>((resolve) => {
      socket.addEventListener("close", (event) => {
        resolve({ code: event.code, reason: event.reason, wasClean: event.wasClean });
      });
    });
    socket.send(new Blob(["blob-first"]));
    socket.send("last");
    expect(await closed).toEqual({ code: 1000, reason: "ok", wasClean: true });
    await serverSawCloseEcho;
    expect(receivedByServer.map((entry) => entry.opcode)).toEqual([0x2, 0x1, 0x8]);
    expect(receivedByServer.slice(0, 2).map((entry) => entry.text)).toEqual(["blob-first", "last"]);
  });

  it("preserves a clean close code when the peer closes the TCP stream right after sending CLOSE", async () => {
    const { port } = await startWsServer((socket, _request, send, onFrame) => {
      onFrame((opcode) => {
        if (opcode === 0x1) {
          const closeBody = Buffer.alloc(2 + 4);
          closeBody.writeUInt16BE(1000, 0);
          closeBody.write("done", 2, "utf8");
          send(0x8, closeBody);
          socket.end();
        }
      });
    });

    const WS = wsOnMachine();
    const socket = new WS(`ws://127.0.0.1:${String(port)}/`);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => {
        resolve();
      });
      socket.addEventListener("error", () => {
        reject(new Error("socket failed to open"));
      });
    });

    const closed = new Promise<{ code: number; reason: string; wasClean: boolean }>((resolve) => {
      socket.addEventListener("close", (event) => {
        resolve({ code: event.code, reason: event.reason, wasClean: event.wasClean });
      });
    });
    socket.send("trigger");
    expect(await closed).toEqual({ code: 1000, reason: "done", wasClean: true });
  });

  it("rejects malformed or non-WebSocket URLs with a SyntaxError DOMException", () => {
    const WS = wsOnMachine();
    expect(() => new WS("not a valid url")).toThrow(DOMException);
    expect(() => new WS("http://127.0.0.1:8080/")).toThrow(DOMException);
  });
});
