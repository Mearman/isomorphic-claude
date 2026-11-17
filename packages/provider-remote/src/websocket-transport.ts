/**
 * The client end of the WebSocket transport. It runs wherever a standard `WebSocket` exists: a browser, a worker, Node 22 and later.
 */
import { providerError } from "providers-contract/errors.ts";
import { CLOSE_UNAUTHORISED, welcomeSchema } from "./handshake.ts";
import type { Transport } from "./transport.ts";

/** What of a WebSocket this module uses, so a test can hand it another. */
export interface WebSocketLike {
  readonly readyState: number;
  send: (data: string) => void;
  close: (code?: number) => void;
  addEventListener: (
    type: "open" | "message" | "close" | "error",
    listener: (event: { data?: unknown; code?: number }) => void,
  ) => void;
}

/** Builds a socket for a URL. */
export type WebSocketFactory = (url: string) => WebSocketLike;

/** What `connect` needs beyond the address. */
export interface ConnectOptions {
  /** The shared secret the server was started with. */
  token: string;
  /** How a socket is made. Default the global `WebSocket`. */
  createSocket?: WebSocketFactory;
  /** How long to wait for the server to accept the token, in milliseconds. Default 10000. */
  handshakeTimeoutMs?: number;
}

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;

/** A socket from the global `WebSocket`. */
function globalSocket(url: string): WebSocketLike {
  return new WebSocket(url);
}

/** The id of a response message, when it is one. */
function idOf(message: unknown): number | undefined {
  if (typeof message !== "object" || message === null) return undefined;
  const id: unknown = Reflect.get(message, "id");

  return typeof id === "number" ? id : undefined;
}

/**
 * Opens a connection, shows the token and resolves with the transport once the server has accepted it.
 * @throws ProviderError - EACCES when the server refuses the token, EIO when the connection fails or the server does not answer in time.
 */
export async function connect(url: string, options: Readonly<ConnectOptions>): Promise<Transport> {
  const socket = (options.createSocket ?? globalSocket)(url);
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  let accepted = false;
  const failAll = (error: Error): void => {
    for (const waiting of pending.values()) waiting.reject(error);
    pending.clear();
  };

  return new Promise<Transport>((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.close();
      reject(providerError("EIO", "connect"));
    }, options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS);
    socket.addEventListener("open", () => {
      socket.send(JSON.stringify({ v: 1, hello: options.token }));
    });
    socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      const message: unknown = JSON.parse(event.data);
      if (!accepted) {
        if (!welcomeSchema.safeParse(message).success) return;
        accepted = true;
        clearTimeout(timer);
        resolve({
          send: async (request) =>
            new Promise<unknown>((resolveReply, rejectReply) => {
              pending.set(request.id, { resolve: resolveReply, reject: rejectReply });
              socket.send(JSON.stringify(request));
            }),
          close: () => {
            socket.close();
          },
        });

        return;
      }
      const id = idOf(message);
      const waiting = id === undefined ? undefined : pending.get(id);
      if (id === undefined || waiting === undefined) return;
      pending.delete(id);
      waiting.resolve(message);
    });
    socket.addEventListener("close", (event) => {
      clearTimeout(timer);
      const error = providerError(event.code === CLOSE_UNAUTHORISED ? "EACCES" : "EIO", "connect");
      if (!accepted) reject(error);
      failAll(error);
    });
    socket.addEventListener("error", () => {
      clearTimeout(timer);
      const error = providerError("EIO", "connect");
      if (!accepted) reject(error);
      failAll(error);
    });
  });
}
