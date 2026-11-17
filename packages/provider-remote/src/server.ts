/**
 * The server end of the WebSocket transport: it serves one provider to one authenticated client at a time. Node only, because it listens.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { WebSocketServer } from "ws";
import type { RawData, WebSocket } from "ws";
import { dispatch } from "providers-contract/protocol.ts";
import type { AsyncProvider } from "providers-contract/provider.ts";
import { CLOSE_BAD_MESSAGE, CLOSE_BUSY, CLOSE_UNAUTHORISED, helloSchema } from "./handshake.ts";

const BYTES_PER_KIBIBYTE = 1024;
const DEFAULT_MAX_MESSAGE_MEBIBYTES = 64;
const DEFAULT_MAX_MESSAGE_BYTES =
  DEFAULT_MAX_MESSAGE_MEBIBYTES * BYTES_PER_KIBIBYTE * BYTES_PER_KIBIBYTE;
const DEFAULT_HELLO_TIMEOUT_MS = 5000;

/** What `serve` is configured with. */
export interface ServeOptions {
  provider: AsyncProvider;
  /** The secret a client must show first. */
  token: string;
  /** Port to listen on; 0 picks a free one. */
  port: number;
  /** Address to listen on. Default loopback only. */
  host?: string;
  /** The largest message accepted, in bytes. */
  maxMessageBytes?: number;
  /** How long a connection may stay silent before it shows its token, in milliseconds. */
  helloTimeoutMs?: number;
  /** Called when an authorised client's connection ends, however it ends, and when the server is closed with one connected. A provider that holds state for its client (background processes) lets go of it here. */
  onClientClose?: () => void;
}

/** A running server. */
export interface RunningServer {
  /** The port it listens on. */
  readonly port: number;
  /** Stops listening and ends the open connection. */
  close: () => Promise<void>;
}

/** Whether two secrets are equal, in time that does not depend on where they differ. */
function sameSecret(given: string, expected: string): boolean {
  const digest = (value: string): Buffer => createHash("sha256").update(value).digest();

  return timingSafeEqual(digest(given), digest(expected));
}

/** The text of a received message. */
function textOf(data: RawData): string {
  if (typeof data === "string") return data;
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");

  return Buffer.from(data instanceof ArrayBuffer ? new Uint8Array(data) : data).toString("utf8");
}

/** Serves `options.provider` to the clients that show the token, one at a time. */
export async function serve(options: Readonly<ServeOptions>): Promise<RunningServer> {
  const server = new WebSocketServer({
    host: options.host ?? "127.0.0.1",
    port: options.port,
    maxPayload: options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES,
  });
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  let active: WebSocket | undefined;

  server.on("connection", (socket) => {
    if (active !== undefined) {
      socket.close(CLOSE_BUSY, "busy");

      return;
    }
    active = socket;
    let authorised = false;
    const timer = setTimeout(() => {
      socket.close(CLOSE_UNAUTHORISED, "no token");
    }, options.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS);
    socket.on("close", () => {
      clearTimeout(timer);
      if (active === socket) active = undefined;
      if (authorised) options.onClientClose?.();
    });
    socket.on("message", (data) => {
      let message: unknown;
      try {
        message = JSON.parse(textOf(data));
      } catch {
        socket.close(CLOSE_BAD_MESSAGE, "not json");

        return;
      }
      if (!authorised) {
        const hello = helloSchema.safeParse(message);
        if (!hello.success || !sameSecret(hello.data.hello, options.token)) {
          socket.close(CLOSE_UNAUTHORISED, "unauthorised");

          return;
        }
        authorised = true;
        clearTimeout(timer);
        socket.send(JSON.stringify({ v: 1, welcome: true }));

        return;
      }
      void dispatch(options.provider, message).then((reply) => {
        socket.send(JSON.stringify(reply));
      });
    });
  });
  const address = server.address();

  return {
    port: typeof address === "object" && address !== null ? address.port : options.port,
    close: async () => {
      for (const client of server.clients) client.terminate();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}
