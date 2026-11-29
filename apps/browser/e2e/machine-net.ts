/**
 * The servers the machine script's network cases put beside the mock model on a sandbox agent that makes connections of its own: certificates made for the run, an https front to the mock that can require a client certificate, and an http proxy that records what it is asked to carry and refuses it. Every key is made in the run's temporary directory and removed with it.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { TLSSocket } from "node:tls";
import type { PeerCertificate } from "node:tls";

/** The passphrase the encrypted copy of the client key is made with. */
export const KEY_PASSPHRASE = "machine-e2e-passphrase";

/** The files of a run's certificates, by name, in `<root>/pki`: a CA, a server certificate it signed for 127.0.0.1, a client certificate it signed and the client key in plain and encrypted form, and a second client certificate and key (`machine-e2e-client-two`) for a case that replaces the first. */
export interface Pki {
  readonly directory: string;
  readonly ca: string;
  readonly serverCert: string;
  readonly serverKey: string;
  readonly clientCert: string;
  readonly clientKey: string;
  readonly clientKeyEncrypted: string;
  readonly secondCert: string;
  readonly secondKey: string;
}

/** Makes a run's certificates with openssl under `root`. */
export function makePki(root: string): Pki {
  const directory = path.join(root, "pki");
  mkdirSync(directory, { recursive: true });
  const openssl = (...args: readonly string[]): void => {
    const result = spawnSync("openssl", args, { cwd: directory, encoding: "utf8" });
    if (result.status !== 0) throw new Error(`openssl ${args[0] ?? ""}: ${result.stderr}`);
  };
  writeFileSync(path.join(directory, "server.ext"), "subjectAltName=IP:127.0.0.1\n");
  openssl(
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    "ca.key",
    "-out",
    "ca.pem",
    "-days",
    "1",
    "-subj",
    "/CN=machine-e2e-ca",
  );
  for (const name of ["server", "client", "client-two"]) {
    openssl(
      "req",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      `${name}.key`,
      "-out",
      `${name}.csr`,
      "-subj",
      `/CN=machine-e2e-${name}`,
    );
    openssl(
      "x509",
      "-req",
      "-in",
      `${name}.csr`,
      "-CA",
      "ca.pem",
      "-CAkey",
      "ca.key",
      "-CAcreateserial",
      "-out",
      `${name}.pem`,
      "-days",
      "1",
      ...(name === "server" ? ["-extfile", "server.ext"] : []),
    );
  }
  openssl(
    "pkey",
    "-in",
    "client.key",
    "-aes256",
    "-out",
    "client-encrypted.key",
    "-passout",
    `pass:${KEY_PASSPHRASE}`,
  );
  const at = (name: string): string => path.join(directory, name);

  return {
    directory,
    ca: at("ca.pem"),
    serverCert: at("server.pem"),
    serverKey: at("server.key"),
    clientCert: at("client.pem"),
    clientKey: at("client.key"),
    clientKeyEncrypted: at("client-encrypted.key"),
    secondCert: at("client-two.pem"),
    secondKey: at("client-two.key"),
  };
}

/** A server a case runs beside the mock: its port, what it has recorded and how to stop it. */
export interface CaseServer {
  readonly port: number;
  readonly log: string[];
  close: () => Promise<void>;
}

/** Listens on a free loopback port and resolves with it. */
async function listen(server: Readonly<http.Server>): Promise<number> {
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("the server has no port");

  return address.port;
}

/** Closes a server and every connection it holds. */
async function stop(server: http.Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
}

/** An https front to the mock at `mockPort`, with the run's server certificate: each request it carries is logged as `client <CN>` (or `client none`), and with `requireClientCert` a client that shows no certificate the CA signed is refused in the handshake. With `resetFirst`, the first model request is not carried: `resetFirst` runs (a case replaces the client's certificate files there) and the connection is reset, as a stale connection is. */
export async function startTlsFront(
  pki: Readonly<Pki>,
  mockPort: number,
  {
    requireClientCert,
    resetFirst,
  }: Readonly<{ requireClientCert: boolean; resetFirst?: () => void }>,
): Promise<CaseServer> {
  let reset = resetFirst === undefined;
  const log: string[] = [];
  const server = https.createServer(
    {
      cert: readFileSync(pki.serverCert),
      key: readFileSync(pki.serverKey),
      ca: readFileSync(pki.ca),
      requestCert: requireClientCert,
      rejectUnauthorized: requireClientCert,
    },
    (request, response) => {
      const { socket } = request;
      // A connection that showed no certificate gets an empty object, whatever the declared type says.
      const peer: Partial<PeerCertificate> =
        socket instanceof TLSSocket ? socket.getPeerCertificate() : {};
      log.push(`client ${[peer.subject?.CN ?? "none"].flat().join(",")}`);
      if (!reset && (request.url ?? "").startsWith("/v1/messages")) {
        reset = true;
        resetFirst?.();
        socket.destroy();

        return;
      }
      const upstream = http.request(
        {
          host: "127.0.0.1",
          port: mockPort,
          method: request.method,
          path: request.url,
          headers: { ...request.headers, host: `127.0.0.1:${String(mockPort)}` },
        },
        (answer) => {
          response.writeHead(answer.statusCode ?? 502, answer.headers);
          answer.pipe(response);
        },
      );
      upstream.once("error", () => {
        response.writeHead(502).end();
      });
      request.pipe(upstream);
    },
  );
  server.on("tlsClientError", (error) => {
    log.push(`refused ${error.message.slice(0, 120)}`);
  });

  return { port: await listen(server), log, close: async () => stop(server) };
}

/** An http proxy that logs each request it is asked to carry (`GET http://host/path`, `CONNECT host:port`) and refuses it with 502, so a request that goes through it never reaches its target. */
export async function startRefusingProxy(): Promise<CaseServer> {
  const log: string[] = [];
  const server = http.createServer((request, response) => {
    log.push(`${request.method ?? ""} ${request.url ?? ""}`);
    response.writeHead(502).end();
  });
  server.on(
    "connect",
    (
      request: Readonly<http.IncomingMessage>,
      socket: Readonly<{ end: (text: string) => void }>,
    ) => {
      log.push(`CONNECT ${request.url ?? ""}`);
      socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    },
  );

  return { port: await listen(server), log, close: async () => stop(server) };
}
