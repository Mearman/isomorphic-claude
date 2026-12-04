/**
 * The node provider's `net` capability: connections and HTTP exchanges made from this machine with Node's `net`, `tls`, `http` and `https`, so they use its resolver, its routes, its trust store and the TLS options a caller gives. Each connection and exchange is kept with what it has received for a reader that follows by cursor, as a process's output is.
 */
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { Duplex, Readable } from "node:stream";
import tls from "node:tls";
import zlib from "node:zlib";
import { providerError } from "providers-contract/errors.ts";
import type {
  ExchangeReadResult,
  NetReadResult,
  TlsOptions,
} from "providers-contract/operations.ts";
import type { RequestOf, SyncNet } from "providers-contract/provider.ts";
import { Channel } from "./node-processes.ts";

const BYTES_PER_KIBIBYTE = 1024;
/** The most bytes one `read` or `response` returns when the caller names no bound. */
const DEFAULT_READ_BYTES = BYTES_PER_KIBIBYTE * BYTES_PER_KIBIBYTE;
/** The most connections and exchanges, open or over and not yet closed by the caller, at once. */
export const DEFAULT_MAX_CONNECTIONS = 256;
const HTTP_PORT = 80;
/** The status a proxy answers `CONNECT` with when it has opened the tunnel. */
const HTTP_OK = 200;
const HTTPS_PORT = 443;

/** Why a connection or an exchange failed, as the contract carries it. */
interface Failure {
  readonly code: string;
  readonly message: string;
}

/** A failure as the contract carries it: Node's code when the error has one (`ECONNREFUSED`, `DEPTH_ZERO_SELF_SIGNED_CERT`), else `EIO`. */
function failureOf(error: unknown): Failure {
  const code: unknown =
    typeof error === "object" && error !== null ? Reflect.get(error, "code") : undefined;

  return {
    code: typeof code === "string" ? code : "EIO",
    message: error instanceof Error ? error.message : String(error),
  };
}

/** Node's TLS options for the contract's: only the fields given, so an absent one keeps Node's default. */
function nodeTls(options: Readonly<TlsOptions> | undefined): tls.ConnectionOptions {
  if (options === undefined) return {};

  return {
    ...(options.ca === undefined ? {} : { ca: options.ca }),
    ...(options.cert === undefined ? {} : { cert: options.cert }),
    ...(options.key === undefined ? {} : { key: options.key }),
    ...(options.passphrase === undefined ? {} : { passphrase: options.passphrase }),
    ...(options.servername === undefined ? {} : { servername: options.servername }),
    ...(options.rejectUnauthorized === undefined
      ? {}
      : { rejectUnauthorized: options.rejectUnauthorized }),
  };
}

/** A connection the table opened. */
interface Connection {
  readonly kind: "connection";
  readonly socket: net.Socket;
  readonly received: Channel;
  state: "connecting" | "open" | "closed";
  error: Failure | null;
  ended: boolean;
  writable: boolean;
}

/** An exchange the table started. */
interface Exchange {
  readonly kind: "exchange";
  readonly request: http.ClientRequest;
  readonly body: Channel;
  head: ExchangeReadResult["head"];
  error: Failure | null;
  ended: boolean;
}

/** The response's body decoded by its `content-encoding`, or as it came when it names none this knows. */
function decoded(response: http.IncomingMessage): Readable {
  const encoding = (response.headers["content-encoding"] ?? "").trim().toLowerCase();
  if (encoding === "gzip" || encoding === "x-gzip") return response.pipe(zlib.createGunzip());
  if (encoding === "deflate") return response.pipe(zlib.createInflate());
  if (encoding === "br") return response.pipe(zlib.createBrotliDecompress());

  return response;
}

/** The error of a tunnel the proxy refused, with the code Node gives a refused connection. */
class TunnelRefused extends Error {
  readonly code = "ECONNREFUSED";
}

/** A tunnel through an `http` proxy to `host:port`, made with `CONNECT`: the socket once the proxy has answered 200. */
async function tunnel(proxy: URL, host: string, port: number): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    const authority = `${host}:${String(port)}`;
    const headers: Record<string, string> = { host: authority };
    if (proxy.username !== "") {
      headers["proxy-authorization"] =
        `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64")}`;
    }
    const request = http.request({
      host: proxy.hostname,
      port: proxy.port === "" ? HTTP_PORT : Number(proxy.port),
      method: "CONNECT",
      path: authority,
      headers,
    });
    request.once("connect", (response, socket) => {
      if (response.statusCode === HTTP_OK) resolve(socket);
      else {
        socket.destroy();
        reject(new TunnelRefused(`the proxy refused the tunnel: ${String(response.statusCode)}`));
      }
    });
    request.once("error", reject);
    request.end();
  });
}

/** A `net` capability for this machine; `endAll` closes every connection and exchange it holds. */
export interface NodeNet {
  readonly net: SyncNet;
  endAll: () => void;
}

/** The certificate sets Node trusts, by the contract's names. */
function certificatesOf(store: "default" | "system" | "bundled" | "extra"): string[] {
  return [...tls.getCACertificates(store)];
}

/** A `net` capability that makes connections from this machine, holding at most `maxConnections` at once. */
export function createNodeNet(maxConnections: number = DEFAULT_MAX_CONNECTIONS): NodeNet {
  const table = new Map<string, Connection | Exchange>();
  let counter = 0;
  const admit = (syscall: string): string => {
    if (table.size >= maxConnections) throw providerError("EAGAIN", syscall);
    counter += 1;

    return `n${String(counter)}`;
  };
  const entry = (id: string, syscall: string): Connection | Exchange => {
    const found = table.get(id);
    if (found === undefined) throw providerError("ESRCH", syscall);

    return found;
  };

  const connect = ({ target, tls: options }: RequestOf<"net", "connect">): { id: string } => {
    const id = admit("connect");
    const plain: net.NetConnectOpts =
      target.kind === "tcp" ? { host: target.host, port: target.port } : { path: target.path };
    const socket =
      options === undefined
        ? net.connect(plain)
        : tls.connect({
            ...plain,
            ...(target.kind === "tcp" && net.isIP(target.host) === 0
              ? { servername: target.host }
              : {}),
            ...nodeTls(options),
          });
    const connection: Connection = {
      kind: "connection",
      socket,
      received: new Channel(),
      state: "connecting",
      error: null,
      ended: false,
      writable: true,
    };
    socket.once(options === undefined ? "connect" : "secureConnect", () => {
      if (connection.state === "connecting") connection.state = "open";
    });
    socket.on("data", (chunk: Buffer) => {
      connection.received.append(chunk);
    });
    socket.once("end", () => {
      connection.ended = true;
    });
    socket.once("error", (error) => {
      connection.error = failureOf(error);
    });
    socket.once("close", () => {
      connection.state = "closed";
      connection.ended = true;
      connection.writable = false;
    });
    table.set(id, connection);

    return { id };
  };

  const read = ({ id, cursor, maxBytes }: RequestOf<"net", "read">): NetReadResult => {
    const connection = entry(id, "read");
    if (connection.kind !== "connection") throw providerError("EINVAL", "read");
    const taken = connection.received.take(cursor, maxBytes ?? DEFAULT_READ_BYTES);

    return {
      data: taken.bytes,
      cursor: taken.next,
      dropped: taken.dropped,
      state: connection.state,
      error: connection.error,
      end: connection.ended && taken.next === connection.received.total,
    };
  };

  const write = ({ id, data, end }: RequestOf<"net", "write">): undefined => {
    const connection = entry(id, "write");
    if (connection.kind !== "connection") throw providerError("EINVAL", "write");
    if (!connection.writable || connection.state === "closed")
      throw providerError("EPIPE", "write");
    if (end) {
      connection.writable = false;
      connection.socket.end(Buffer.from(data));
    } else connection.socket.write(Buffer.from(data));

    return undefined;
  };

  const close = ({ id }: RequestOf<"net", "close">): undefined => {
    const found = entry(id, "close");
    if (found.kind === "connection") {
      if (!found.writable && found.error === null) found.socket.destroySoon();
      else found.socket.destroy();
    } else found.request.destroy();
    table.delete(id);

    return undefined;
  };

  const fetch = (request: RequestOf<"net", "fetch">): { id: string } => {
    const id = admit("fetch");
    const url = new URL(request.url);
    const secure = url.protocol === "https:";
    if (!secure && url.protocol !== "http:") throw providerError("EINVAL", "fetch");
    const port = url.port === "" ? (secure ? HTTPS_PORT : HTTP_PORT) : Number(url.port);
    // An object of names, with a list for a name given more than once: Node then adds only what HTTP/1.1 needs to carry the request (`host`, the body's length and `connection`).
    const headers: Record<string, string | string[]> = {};
    for (const [name, value] of request.headers) {
      const known = headers[name];
      headers[name] =
        known === undefined ? value : [...(Array.isArray(known) ? known : [known]), value];
    }
    const proxy = request.proxy === undefined ? undefined : new URL(request.proxy);
    const tlsOptions = nodeTls(request.tls);
    const options: http.RequestOptions & tls.ConnectionOptions = {
      method: request.method,
      headers,
      ...(secure ? tlsOptions : {}),
      // A fresh agent for each exchange, so no connection made with other TLS options is reused for this one.
      agent: false,
    };
    if (request.socketPath !== undefined) {
      options.socketPath = request.socketPath;
      options.path = `${url.pathname}${url.search}`;
      options.host = url.hostname;
    } else if (proxy !== undefined && !secure) {
      // A plain request through a proxy is sent to the proxy with the whole address as its target.
      options.host = proxy.hostname;
      options.port = proxy.port === "" ? HTTP_PORT : Number(proxy.port);
      options.path = url.href;
    } else {
      options.host = url.hostname;
      options.port = port;
      options.path = `${url.pathname}${url.search}`;
    }
    if (proxy !== undefined && secure && request.socketPath === undefined) {
      // An https request through a proxy goes over a CONNECT tunnel, with TLS to the host inside it. Node uses `createConnection` only for a request given no agent.
      delete options.agent;
      options.createConnection = (_options, done) => {
        tunnel(proxy, url.hostname, port).then(
          (socket) => {
            done(
              null,
              tls.connect({
                socket,
                // The host the certificate is checked against; a name, unlike an address, is also sent as the server name.
                host: url.hostname,
                ...(net.isIP(url.hostname) === 0 ? { servername: url.hostname } : {}),
                ...tlsOptions,
              }),
            );
          },
          (error: unknown) => {
            done(error instanceof Error ? error : new Error(String(error)), new net.Socket());
          },
        );

        return undefined;
      };
    }
    const outgoing = (secure ? https : http).request(options);
    const started: Exchange = {
      kind: "exchange",
      request: outgoing,
      body: new Channel(),
      head: null,
      error: null,
      ended: false,
    };
    outgoing.once("response", (response) => {
      const pairs: [string, string][] = [];
      for (let index = 0; index + 1 < response.rawHeaders.length; index += 2) {
        pairs.push([response.rawHeaders[index] ?? "", response.rawHeaders[index + 1] ?? ""]);
      }
      started.head = {
        status: response.statusCode ?? 0,
        statusText: response.statusMessage ?? "",
        headers: pairs,
      };
      const body = request.decompress ? decoded(response) : response;
      body.on("data", (chunk: Buffer) => {
        started.body.append(chunk);
      });
      body.once("end", () => {
        started.ended = true;
      });
      body.once("error", (error) => {
        started.error = failureOf(error);
      });
      response.once("aborted", () => {
        started.error ??= { code: "ECONNRESET", message: "the response was cut off" };
      });
    });
    outgoing.once("error", (error) => {
      started.error = failureOf(error);
    });
    outgoing.end(request.body === undefined ? undefined : Buffer.from(request.body));
    table.set(id, started);

    return { id };
  };

  const response = ({ id, cursor, maxBytes }: RequestOf<"net", "response">): ExchangeReadResult => {
    const found = entry(id, "fetch");
    if (found.kind !== "exchange") throw providerError("EINVAL", "fetch");
    const taken = found.body.take(cursor, maxBytes ?? DEFAULT_READ_BYTES);

    return {
      head: found.head,
      body: taken.bytes,
      cursor: taken.next,
      dropped: taken.dropped,
      error: found.error,
      end: found.ended && taken.next === found.body.total,
    };
  };

  return {
    net: {
      connect,
      read,
      write,
      close,
      fetch,
      response,
      certificates: ({ store }) => certificatesOf(store),
    },
    endAll: () => {
      for (const found of table.values()) {
        if (found.kind === "connection") found.socket.destroy();
        else found.request.destroy();
      }
      table.clear();
    },
  };
}
