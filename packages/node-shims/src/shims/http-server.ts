/**
 * `http.createServer` in the process's loopback (see `loopback.ts`): an HTTP/1.1 server whose connections are loopback connections. It reads each request's head and its body (by `content-length`, or chunked), hands the request and a response to `request` listeners, and writes the response with a `content-length` when the whole body is known at its first write and in chunks otherwise. Each connection carries one request and closes once its response is written, which every client accepts.
 */
import { Buffer } from "buffer";
import { LoopbackServer, type LoopbackSocket } from "./loopback.ts";
import { Readable } from "./stream.ts";
import EventEmitter from "./events.ts";

const STATUS_TEXT: Readonly<Record<number, string>> = {
  200: "OK",
  201: "Created",
  204: "No Content",
  301: "Moved Permanently",
  302: "Found",
  303: "See Other",
  304: "Not Modified",
  307: "Temporary Redirect",
  308: "Permanent Redirect",
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  500: "Internal Server Error",
  502: "Bad Gateway",
  503: "Service Unavailable",
};

const HEAD_END = "\r\n\r\n";
const LINE_END = "\r\n";
const HEX = 16;
const OK = 200;
const NO_CONTENT = 204;
const NOT_MODIFIED = 304;
const NO_BODY_STATUSES = new Set([NO_CONTENT, NOT_MODIFIED]);

/** A request as the server reads it: its line and headers, and its body as a readable. */
export class IncomingMessage extends Readable {
  method: string;

  url: string;

  httpVersion = "1.1";

  httpVersionMajor = 1;

  httpVersionMinor = 1;

  /** The headers by lower-case name; a repeated header's values are joined with a comma, as Node joins most. */
  readonly headers: Record<string, string> = {};

  /** The headers as they came, name and value in turn. */
  readonly rawHeaders: string[] = [];

  complete = false;

  aborted = false;

  readonly socket: LoopbackSocket;

  readonly connection: LoopbackSocket;

  constructor(socket: LoopbackSocket, method: string, url: string) {
    super({ read: () => undefined });
    this.socket = socket;
    this.connection = socket;
    this.method = method;
    this.url = url;
  }
}

/** A response the server writes to its connection. */
export class ServerResponse extends EventEmitter {
  statusCode = OK;

  statusMessage = "";

  headersSent = false;

  finished = false;

  writableEnded = false;

  readonly socket: LoopbackSocket;

  readonly req: IncomingMessage;

  readonly #headers = new Map<string, { name: string; value: string | readonly string[] }>();

  /** Whether the body goes out in chunks: the head was sent before the body's length was known. */
  #chunked = false;

  constructor(request: IncomingMessage) {
    super();
    this.req = request;
    this.socket = request.socket;
  }

  setHeader(name: string, value: number | string | readonly string[]): this {
    this.#headers.set(name.toLowerCase(), {
      name,
      value: typeof value === "number" ? String(value) : value,
    });

    return this;
  }

  getHeader(name: string): string | readonly string[] | undefined {
    return this.#headers.get(name.toLowerCase())?.value;
  }

  getHeaders(): Record<string, string | readonly string[]> {
    return Object.fromEntries([...this.#headers].map(([key, { value }]) => [key, value]));
  }

  getHeaderNames(): string[] {
    return [...this.#headers.keys()];
  }

  hasHeader(name: string): boolean {
    return this.#headers.has(name.toLowerCase());
  }

  removeHeader(name: string): void {
    this.#headers.delete(name.toLowerCase());
  }

  /** Sets the status, its text and more headers; the head itself goes out with the first write. */
  writeHead(status: number, second?: unknown, third?: unknown): this {
    this.statusCode = status;
    if (typeof second === "string") this.statusMessage = second;
    const headers = typeof second === "object" && second !== null ? second : third;
    if (typeof headers === "object" && headers !== null) {
      for (const [name, value] of Object.entries(headers)) {
        if (typeof value === "string" || typeof value === "number" || Array.isArray(value)) {
          this.setHeader(name, Array.isArray(value) ? value.map(String) : value);
        }
      }
    }

    return this;
  }

  /** Sends the head now, before any body, so the body goes out in chunks. */
  flushHeaders(): void {
    this.#sendHead(undefined);
  }

  write(chunk: unknown, second?: unknown, third?: unknown): boolean {
    const body = bodyBytes(chunk, second);
    this.#sendHead(undefined);
    if (body.length > 0) this.#sendBody(body);
    const done = typeof second === "function" ? second : third;
    if (typeof done === "function") Reflect.apply(done, undefined, []);

    return true;
  }

  /** Writes what is left of the response, ends the connection and emits `finish`. */
  end(chunk?: unknown, second?: unknown, third?: unknown): this {
    if (this.writableEnded) return this;
    const body =
      typeof chunk === "function" || chunk === undefined
        ? Buffer.alloc(0)
        : bodyBytes(chunk, second);
    this.#sendHead(body.length);
    if (body.length > 0) this.#sendBody(body);
    if (this.#chunked) this.socket.write(`0${HEAD_END}`);
    this.writableEnded = true;
    this.finished = true;
    this.socket.end();
    const done = [chunk, second, third].find((part) => typeof part === "function");
    if (typeof done === "function") Reflect.apply(done, undefined, []);
    this.emit("finish");
    this.emit("close");

    return this;
  }

  /** Writes the status line and headers once: with the body's length when `length` gives it and no length or encoding was set, else chunked. */
  #sendHead(length: number | undefined): void {
    if (this.headersSent) return;
    this.headersSent = true;
    const bodiless = NO_BODY_STATUSES.has(this.statusCode) || this.req.method === "HEAD";
    if (!bodiless && !this.hasHeader("content-length") && !this.hasHeader("transfer-encoding")) {
      if (length === undefined) {
        this.#chunked = true;
        this.setHeader("Transfer-Encoding", "chunked");
      } else this.setHeader("Content-Length", length);
    }
    this.setHeader("Connection", "close");
    const text =
      this.statusMessage === "" ? (STATUS_TEXT[this.statusCode] ?? "") : this.statusMessage;
    const lines = [`HTTP/1.1 ${String(this.statusCode)} ${text}`];
    for (const { name, value } of this.#headers.values()) {
      for (const one of typeof value === "string" ? [value] : value) lines.push(`${name}: ${one}`);
    }
    this.socket.write(`${lines.join(LINE_END)}${HEAD_END}`);
  }

  #sendBody(body: Buffer): void {
    if (NO_BODY_STATUSES.has(this.statusCode) || this.req.method === "HEAD") return;
    if (this.#chunked) {
      this.socket.write(`${body.length.toString(HEX)}${LINE_END}`);
      this.socket.write(body);
      this.socket.write(LINE_END);
    } else this.socket.write(body);
  }
}

/** A body chunk as bytes. */
function bodyBytes(chunk: unknown, encoding: unknown): Buffer {
  if (typeof chunk === "string") {
    return Buffer.from(
      chunk,
      typeof encoding === "string" && Buffer.isEncoding(encoding) ? encoding : "utf8",
    );
  }
  if (chunk instanceof Uint8Array) return Buffer.from(chunk);
  throw new TypeError("a response body is a string, a Buffer or a Uint8Array");
}

/** What a request's head says of its body: how many bytes follow, or that they come in chunks. */
type Framing = { readonly kind: "length"; readonly length: number } | { readonly kind: "chunked" };

/** Reads one request from a connection: emits it once its head has arrived, then feeds it its body. */
function readRequest(socket: LoopbackSocket, onRequest: (request: IncomingMessage) => void): void {
  let buffered = Buffer.alloc(0);
  let request: IncomingMessage | undefined;
  let framing: Framing | undefined;
  /** The bytes of the body still owed, for a body with a length. */
  let owed = 0;
  const finish = (): void => {
    if (request === undefined || request.complete) return;
    request.complete = true;
    request.push(null);
  };
  /** Takes what has arrived of a chunked body, as far as whole chunks go; true once the last chunk has. */
  const takeChunks = (): boolean => {
    for (;;) {
      const lineEnd = buffered.indexOf(LINE_END);
      if (lineEnd === -1) return false;
      const size = Number.parseInt(buffered.subarray(0, lineEnd).toString("latin1"), HEX);
      if (Number.isNaN(size)) {
        socket.destroy();

        return false;
      }
      if (size === 0) return true;
      if (buffered.length < lineEnd + LINE_END.length + size + LINE_END.length) return false;
      const start = lineEnd + LINE_END.length;
      request?.push(Buffer.from(buffered.subarray(start, start + size)));
      buffered = buffered.subarray(start + size + LINE_END.length);
    }
  };
  socket.on("data", (chunk: Buffer) => {
    buffered = Buffer.concat([buffered, chunk]);
    if (request === undefined) {
      const headEnd = buffered.indexOf(HEAD_END);
      if (headEnd === -1) return;
      const [line = "", ...fields] = buffered
        .subarray(0, headEnd)
        .toString("latin1")
        .split(LINE_END);
      buffered = buffered.subarray(headEnd + HEAD_END.length);
      const [method = "GET", url = "/", version = "HTTP/1.1"] = line.split(" ");
      request = new IncomingMessage(socket, method, url);
      request.httpVersion = version.replace(/^HTTP\//u, "");
      for (const field of fields) {
        const colon = field.indexOf(":");
        if (colon === -1) continue;
        const name = field.slice(0, colon).trim();
        const value = field.slice(colon + 1).trim();
        request.rawHeaders.push(name, value);
        const key = name.toLowerCase();
        const earlier = request.headers[key];
        request.headers[key] = earlier === undefined ? value : `${earlier}, ${value}`;
      }
      framing =
        request.headers["transfer-encoding"]?.toLowerCase().includes("chunked") === true
          ? { kind: "chunked" }
          : { kind: "length", length: Number(request.headers["content-length"] ?? "0") || 0 };
      owed = framing.kind === "length" ? framing.length : 0;
      onRequest(request);
    }
    if (framing?.kind === "chunked") {
      if (takeChunks()) finish();

      return;
    }
    const take = buffered.subarray(0, owed);
    buffered = buffered.subarray(take.length);
    owed -= take.length;
    if (take.length > 0) request.push(Buffer.from(take));
    if (owed === 0) finish();
  });
  socket.on("end", () => {
    if (request !== undefined && !request.complete) {
      request.aborted = true;
      finish();
    }
  });
}

/** What a server calls for each request. */
export type RequestListener = (request: IncomingMessage, response: ServerResponse) => void;

/** An HTTP server in the process's loopback; see the module comment. Node's options argument is accepted before the listener and not read. */
export class HttpServer extends LoopbackServer {
  /** How long a connection may sit idle, as Node's servers say; the loopback never times one out. */
  timeout = 0;

  keepAliveTimeout = 0;

  headersTimeout = 0;

  requestTimeout = 0;

  constructor(
    options?: Readonly<Record<string, unknown>> | RequestListener,
    onRequest?: RequestListener,
  ) {
    super();
    const listener = typeof options === "function" ? options : onRequest;
    if (listener !== undefined) {
      this.on("request", (request: IncomingMessage, response: ServerResponse) => {
        listener(request, response);
      });
    }
    this.on("connection", (socket: LoopbackSocket) => {
      readRequest(socket, (request) => {
        this.emit("request", request, new ServerResponse(request));
      });
    });
  }

  setTimeout(): this {
    return this;
  }
}
