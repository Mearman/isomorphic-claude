/**
 * An HTTP/1.1 exchange with a server the process itself listens with (`loopback.ts`), for the shims' http client: the request is written to a loopback connection and the reply, which such a server ends by closing the connection, is read whole and handed back as a `Response`, as a fetch would hand it.
 */
import { Buffer } from "buffer";
import { type ConnectTarget, listenerFor, LoopbackSocket } from "./loopback.ts";

const LINE_END = "\r\n";
const HEAD_END = "\r\n\r\n";
const HEX = 16;

const SWITCHING_PROTOCOLS = 101;
const NO_CONTENT = 204;
const RESET_CONTENT = 205;
const NOT_MODIFIED = 304;

/** The statuses whose reply has no body, which a `Response` refuses one for. */
const NO_BODY_STATUSES: ReadonlySet<number> = new Set([
  SWITCHING_PROTOCOLS,
  NO_CONTENT,
  RESET_CONTENT,
  NOT_MODIFIED,
]);

/** What a loopback exchange sends. */
export interface LoopbackRequest {
  readonly method: string;
  /** The request target: the path with its query. */
  readonly path: string;
  /** The `host` header's value. */
  readonly host: string;
  readonly headers: Readonly<Headers>;
  readonly body: Uint8Array | undefined;
  readonly signal: AbortSignal;
}

/** Whether a server the process listens with answers at `target`. */
export function listensAt(target: Readonly<ConnectTarget>): boolean {
  return listenerFor(target) !== undefined;
}

/** The body of a chunked reply, decoded; what follows the last chunk (trailers) is left out. */
function unchunked(bytes: Buffer): Buffer {
  const parts: Buffer[] = [];
  let rest = bytes;
  for (;;) {
    const lineEnd = rest.indexOf(LINE_END);
    if (lineEnd === -1) break;
    const size = Number.parseInt(rest.subarray(0, lineEnd).toString("latin1"), HEX);
    if (Number.isNaN(size) || size === 0) break;
    const start = lineEnd + LINE_END.length;
    parts.push(rest.subarray(start, start + size));
    rest = rest.subarray(start + size + LINE_END.length);
  }

  return Buffer.concat(parts);
}

/** The `Response` the bytes of a whole HTTP/1.1 reply stand for. */
function responseOf(bytes: Buffer): Response {
  const headEnd = bytes.indexOf(HEAD_END);
  if (headEnd === -1) throw new Error("the loopback server closed the connection before replying");
  const [statusLine = "", ...fields] = bytes
    .subarray(0, headEnd)
    .toString("latin1")
    .split(LINE_END);
  const [, code = "", ...words] = statusLine.split(" ");
  const status = Number(code);
  const headers = new Headers();
  for (const field of fields) {
    const colon = field.indexOf(":");
    if (colon !== -1) headers.append(field.slice(0, colon).trim(), field.slice(colon + 1).trim());
  }
  const raw = bytes.subarray(headEnd + HEAD_END.length);
  const body =
    headers.get("transfer-encoding")?.toLowerCase().includes("chunked") === true
      ? unchunked(raw)
      : raw;
  headers.delete("transfer-encoding");

  return new Response(NO_BODY_STATUSES.has(status) ? null : Uint8Array.from(body), {
    status,
    statusText: words.join(" "),
    headers,
  });
}

/**
 * Sends `request` to the server listening at `target` in this process and resolves with its reply once the server closes the connection.
 * @throws (rejects) When no server listens there (ECONNREFUSED or ENOENT, as `net.connect` reports it), when the connection fails or ends before a reply, or when `request.signal` aborts.
 */
export async function loopbackExchange(
  target: Readonly<ConnectTarget>,
  request: Readonly<LoopbackRequest>,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const socket = new LoopbackSocket();
    const chunks: Buffer[] = [];
    const abort = (): void => {
      socket.destroy();
      reject(new Error("The operation was aborted", { cause: request.signal.reason }));
    };
    request.signal.addEventListener("abort", abort, { once: true });
    socket.on("data", (chunk: Uint8Array) => {
      chunks.push(Buffer.from(chunk));
    });
    socket.on("error", (error: Error) => {
      request.signal.removeEventListener("abort", abort);
      reject(error);
    });
    socket.on("end", () => {
      request.signal.removeEventListener("abort", abort);
      try {
        resolve(responseOf(Buffer.concat(chunks)));
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
    socket.connectTo(target, () => {
      const lines = [`${request.method} ${request.path} HTTP/1.1`, `Host: ${request.host}`];
      for (const [name, value] of request.headers) lines.push(`${name}: ${value}`);
      if (request.body !== undefined) lines.push(`Content-Length: ${String(request.body.length)}`);
      lines.push("Connection: close");
      socket.write(`${lines.join(LINE_END)}${HEAD_END}`);
      if (request.body !== undefined) socket.write(Buffer.from(request.body));
      socket.end();
    });
  });
}
