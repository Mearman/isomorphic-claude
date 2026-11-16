import http from "node:http";
import type { IncomingHttpHeaders } from "node:http";
import { text } from "node:stream/consumers";

/** What a request to a local server answered. */
export interface Answer {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

/** The parts of a request to a local server. */
export interface Call {
  port: number;
  /** The request target exactly as sent: no normalisation, so `..` segments reach the server. */
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

/** Sends one request to 127.0.0.1 with the path untouched, and resolves with the whole reply. */
export async function call(options: Call): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: "127.0.0.1",
        port: options.port,
        path: options.path,
        method: options.method ?? "GET",
        headers: options.headers ?? {},
        agent: false,
      },
      (reply) => {
        text(reply).then((body) => {
          resolve({ status: reply.statusCode ?? 0, headers: reply.headers, body });
        }, reject);
      },
    );
    request.on("error", reject);
    request.end(options.body);
  });
}

/** Starts `server` listening on a free loopback port and resolves with that port. */
export async function listenOnFreePort(server: http.Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no TCP address");

  return address.port;
}

/** Closes `server`, dropping any connection still open, and resolves once it has stopped. */
export async function closeServer(server: http.Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}
