/**
 * Node's `http.request` and `https.request` on `fetch`: a `ClientRequest` that gathers its body and sends one fetch call when it ends, and an `IncomingMessage` that streams the reply. Claude Code's own HTTP client and its OpenTelemetry exporters send through these. A request to a server the process itself listens with, at a loopback port or a socket path, goes over the process's loopback (`http-loopback.ts`); any other goes by fetch. An agent passed in is accepted and unused except for its TLS options, a request's TLS options go to the fetch as Bun's `tls` option (which a fetch the machine carries out honours, and a browser's ignores), and a redirect is reported as the reply it is, never followed, as Node does.
 */
import { Buffer } from "buffer";
import { toBuffer } from "./bytes.ts";
import EventEmitter from "./events.ts";
import { listensAt, loopbackExchange } from "./http-loopback.ts";
import type { ConnectTarget } from "./loopback.ts";
import { Readable, Writable } from "./stream.ts";

declare global {
  /** The `fetch` a request made through Node's http or https client is sent with, when the host routes those requests apart from the realm's own `fetch` (the page's runner sends them through the page server's guarded relay). Without it they are sent with `globalThis.fetch`. */
  var __NODE_HTTP_FETCH: typeof fetch | undefined;
}

/** The reason phrase of each status code the shims name, as Node's `http.STATUS_CODES` gives it. */
export const STATUS_CODES: Readonly<Record<number, string>> = {
  200: "OK",
  201: "Created",
  202: "Accepted",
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
  408: "Request Timeout",
  409: "Conflict",
  413: "Payload Too Large",
  429: "Too Many Requests",
  500: "Internal Server Error",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout",
};

/** Request headers a fetch sets itself or refuses: the connection's own, the host and the body's length. */
const CONNECTION_HEADERS: ReadonlySet<string> = new Set([
  "connection",
  "content-length",
  "host",
  "keep-alive",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** The methods whose request a fetch refuses to give a body. */
const BODILESS_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD"]);

/** A header value as Node takes it. */
type HeaderValue = string | number | readonly string[];

/** The callback `request` and `get` take: called with the reply once its status and headers arrive. */
type ResponseCallback = (response: IncomingMessage) => void;

/** Reads a field of an options object that may hold anything. */
function field(options: object | undefined, name: string): unknown {
  return options === undefined ? undefined : Reflect.get(options, name);
}

/** Each value a header sends: one per item of a list. */
function valuesOf(value: HeaderValue): readonly string[] {
  return typeof value === "string" || typeof value === "number" ? [String(value)] : value;
}

/** Whether `value` is a value Node takes for a header. */
function isHeaderValue(value: unknown): value is HeaderValue {
  return (
    typeof value === "string" ||
    typeof value === "number" ||
    (Array.isArray(value) && value.every((item) => typeof item === "string"))
  );
}

/** The socket a request reports: a stand-in whose option setters do nothing, since a fetch has no socket to tune. It goes through a new connection's states as Node's does, `connecting` until it emits `connect` (and, for https, `secureConnect`), because a client may wait for the connection before it sends the request. */
class RequestSocket extends EventEmitter {
  readonly remoteAddress: string;

  readonly remotePort: number;

  readonly encrypted: boolean;

  connecting = true;

  pending = true;

  constructor(target: Readonly<URL>) {
    super();
    this.remoteAddress = target.hostname;
    this.remotePort = Number(target.port);
    this.encrypted = target.protocol === "https:";
  }

  /** Marks the stand-in connected and emits what a new connection emits on connecting. */
  connected(): void {
    this.connecting = false;
    this.pending = false;
    this.emit("connect");
    if (this.encrypted) this.emit("secureConnect");
  }

  setKeepAlive(): this {
    return this;
  }

  setNoDelay(): this {
    return this;
  }

  setTimeout(): this {
    return this;
  }

  ref(): this {
    return this;
  }

  unref(): this {
    return this;
  }

  destroy(): void {
    // A fetch has no socket to close: the request's own `destroy` aborts it.
  }
}

/** The error of a request whose fetch failed. A fetch says nothing of why, so it carries Node's code for a connection that ended without a reply. */
class RequestError extends Error {
  readonly code = "ECONNRESET";

  constructor(target: Readonly<URL>, cause: unknown) {
    super(
      `request to ${target.href} failed: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
}

/** The default port of each scheme the client sends. */
const DEFAULT_PORTS: Readonly<Record<string, number>> = { "http:": 80, "https:": 443 };

/** Where a request goes over the loopback: its socket path, else its loopback host and port when a server the process listens with is there; undefined for a request that goes by fetch. */
function loopbackTargetOf(
  target: Readonly<URL>,
  socketPath: string | undefined,
): ConnectTarget | undefined {
  if (socketPath !== undefined) return { path: socketPath, host: undefined, port: undefined };
  const local = {
    path: undefined,
    host: target.hostname.replace(/^\[(.*)\]$/u, "$1"),
    port: target.port === "" ? DEFAULT_PORTS[target.protocol] : Number(target.port),
  };

  return listensAt(local) ? local : undefined;
}

/** The headers of a reply as Node gives them: lower-case names, `set-cookie` as a list. A fetch has already decoded the body, so its encoding and the encoded length are left out, and a client never decodes it twice. */
function replyHeaders(headers: Readonly<Headers>): Record<string, string | string[]> {
  const result: Record<string, string | string[]> = {};
  const decoded = headers.has("content-encoding");
  for (const [name, value] of headers) {
    if (name === "set-cookie") continue;
    if (decoded && (name === "content-encoding" || name === "content-length")) continue;
    result[name] = value;
  }
  const cookies = headers.getSetCookie();
  if (cookies.length > 0) result["set-cookie"] = cookies;

  return result;
}

/** A reply to a request: its status and headers, and its body as a readable stream of bytes. */
export class IncomingMessage extends Readable {
  readonly statusCode: number;

  readonly statusMessage: string;

  readonly headers: Readonly<Record<string, string | string[]>>;

  readonly rawHeaders: readonly string[];

  readonly trailers: Readonly<Record<string, string>> = {};

  readonly rawTrailers: readonly string[] = [];

  readonly httpVersion = "1.1";

  readonly httpVersionMajor = 1;

  readonly httpVersionMinor = 1;

  readonly url = "";

  readonly method = null;

  /** Set once the whole body has been read. */
  complete = false;

  aborted = false;

  readonly req: ClientRequest;

  readonly socket: RequestSocket;

  private readonly reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

  constructor(req: ClientRequest, response: Readonly<Response>) {
    super();
    this.req = req;
    this.socket = req.socket;
    this.statusCode = response.status;
    this.statusMessage =
      response.statusText === "" ? (STATUS_CODES[response.status] ?? "") : response.statusText;
    this.headers = replyHeaders(response.headers);
    this.rawHeaders = Object.entries(this.headers).flatMap(([name, value]) =>
      Array.isArray(value) ? value.flatMap((one) => [name, one]) : [name, value],
    );
    this.reader = response.body?.getReader();
  }

  /** Reads the body into the stream until it ends, telling the request of each chunk so its idle timer starts again. A body that fails mid-way destroys the stream with the error, after `aborted`. */
  async pump(touch: () => void): Promise<void> {
    if (this.reader === undefined) {
      this.complete = true;
      this.push(null);

      return;
    }
    try {
      await this.pumpFrom(this.reader, touch);
      this.complete = true;
      this.push(null);
    } catch (error) {
      if (this.destroyed) return;
      this.aborted = true;
      this.emit("aborted");
      this.destroy(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** Pushes each chunk `reader` yields until it is done; one read at a time, since each chunk must be pushed in order. */
  private async pumpFrom(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    touch: () => void,
  ): Promise<void> {
    const { done, value } = await reader.read();
    if (done) return;
    touch();
    this.push(Buffer.from(value));
    await this.pumpFrom(reader, touch);
  }

  /** Sets the request's idle timer, as Node's `message.setTimeout` sets its socket's. */
  setTimeout(ms: number, callback?: () => void): this {
    this.req.setTimeout(ms, callback);

    return this;
  }

  override destroy(error?: Error): this {
    if (!this.destroyed) void this.reader?.cancel().catch(() => undefined);

    return super.destroy(error);
  }
}

/** Where a request goes and how, read from Node's overloaded arguments. */
interface RequestPlan {
  readonly target: URL;
  readonly method: string;
  readonly headers: Readonly<Record<string, HeaderValue>>;
  readonly timeout: number | undefined;
  readonly signal: AbortSignal | undefined;
  readonly socketPath: string | undefined;
  /** The TLS options of an https request (`ca`, `cert`, `key`, `passphrase`, `servername`, `rejectUnauthorized`), from its options or else its agent's, as Bun's `fetch` takes them in `tls`. */
  readonly tls: Readonly<Record<string, unknown>> | undefined;
  readonly callback: ResponseCallback | undefined;
}

/** The TLS options Node's https client reads from a request's options, and from its agent's when the request's name none. */
const TLS_FIELDS = ["ca", "cert", "key", "passphrase", "servername", "rejectUnauthorized"] as const;

/** The TLS options of a request, or undefined when it and its agent give none. */
function tlsOf(options: object | undefined): Readonly<Record<string, unknown>> | undefined {
  const agent = field(options, "agent");
  const agentOptions =
    typeof agent === "object" && agent !== null ? field(agent, "options") : undefined;
  const chosen = Object.fromEntries(
    TLS_FIELDS.flatMap((name) => {
      const value =
        field(options, name) ??
        (typeof agentOptions === "object" && agentOptions !== null
          ? field(agentOptions, name)
          : undefined);

      return value === undefined ? [] : [[name, value]];
    }),
  );

  return Object.keys(chosen).length === 0 ? undefined : chosen;
}

/** The URL of a request: the URL given, if any, with the options' protocol, host, port and path over it. An IPv6 host is put in brackets. */
function targetOf(url: URL | undefined, options: object | undefined, protocol: string): URL {
  const given = (name: string): string | undefined => {
    const value = field(options, name);

    return typeof value === "string" || typeof value === "number" ? String(value) : undefined;
  };
  const scheme = given("protocol") ?? url?.protocol ?? protocol;
  const host = given("hostname") ?? given("host") ?? url?.hostname ?? "localhost";
  const port = given("port") ?? url?.port ?? "";
  const path = given("path") ?? (url === undefined ? "/" : `${url.pathname}${url.search}`);
  const bracketed = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;

  return new URL(`${scheme}//${bracketed}${port === "" ? "" : `:${port}`}${path}`);
}

/** The headers of a request: the options' own, with an `authorization` built from `auth` (or the URL's user and password) when they name none. */
function headersOf(url: URL | undefined, options: object | undefined): Record<string, HeaderValue> {
  const given = field(options, "headers");
  const headers: Record<string, HeaderValue> = {};
  if (typeof given === "object" && given !== null) {
    for (const [name, value] of Object.entries(given))
      if (isHeaderValue(value)) headers[name] = value;
  }
  const auth = field(options, "auth");
  const credentials =
    typeof auth === "string"
      ? auth
      : url !== undefined && url.username !== ""
        ? `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`
        : undefined;
  const named = Object.keys(headers).some((name) => name.toLowerCase() === "authorization");
  if (credentials !== undefined && !named) {
    headers["authorization"] = `Basic ${Buffer.from(credentials).toString("base64")}`;
  }

  return headers;
}

/** Reads `request`'s arguments: `(url, [options], [callback])` or `(options, [callback])`, the URL a string or a `URL`. */
function planOf(args: readonly unknown[], protocol: string): RequestPlan {
  const [first, second, third] = args;
  const url =
    typeof first === "string"
      ? new URL(first)
      : first instanceof URL
        ? new URL(first.href)
        : undefined;
  const optionsArgument = url === undefined ? first : second;
  const options =
    typeof optionsArgument === "object" && optionsArgument !== null ? optionsArgument : undefined;
  const callback = [second, third].find(
    (argument): argument is ResponseCallback => typeof argument === "function",
  );
  const method = field(options, "method");
  const timeout = field(options, "timeout");
  const signal = field(options, "signal");
  const socketPath = field(options, "socketPath");

  return {
    target: targetOf(url, options, protocol),
    method: typeof method === "string" ? method.toUpperCase() : "GET",
    headers: headersOf(url, options),
    timeout: typeof timeout === "number" ? timeout : undefined,
    signal: signal instanceof AbortSignal ? signal : undefined,
    socketPath: typeof socketPath === "string" ? socketPath : undefined,
    tls: tlsOf(options),
    callback,
  };
}

/** An outgoing request. Written bytes are held until `end`, then sent in one fetch; the reply arrives as `response`. */
export class ClientRequest extends Writable {
  readonly method: string;

  readonly path: string;

  readonly host: string;

  readonly protocol: string;

  readonly socket: RequestSocket;

  readonly connection: RequestSocket;

  readonly reusedSocket = false;

  aborted = false;

  headersSent = false;

  private readonly target: URL;

  private readonly headerMap = new Map<string, [string, HeaderValue]>();

  private readonly chunks: Buffer[] = [];

  private readonly controller = new AbortController();

  private idleMs: number | undefined;

  private idleTimer: ReturnType<typeof setTimeout> | undefined;

  private settled = false;

  constructor(plan: Readonly<RequestPlan>) {
    super();
    this.target = plan.target;
    this.method = plan.method;
    this.path = `${plan.target.pathname}${plan.target.search}`;
    this.host = plan.target.hostname;
    this.protocol = plan.target.protocol;
    this.socket = new RequestSocket(plan.target);
    this.connection = this.socket;
    for (const [name, value] of Object.entries(plan.headers)) this.setHeader(name, value);
    if (plan.callback !== undefined) this.once("response", plan.callback);
    if (plan.timeout !== undefined) this.setTimeout(plan.timeout);
    plan.signal?.addEventListener("abort", () => {
      this.destroy(new Error("The operation was aborted", { cause: plan.signal?.reason }));
    });
    this.writableState.writer = (chunk, _encoding, next) => {
      this.chunks.push(toBuffer(chunk));
      next();
    };
    this.writableState.finalizer = (finish) => {
      finish();
      this.dispatch(plan.socketPath, plan.tls);
    };
    queueMicrotask(() => {
      if (this.destroyed) return;
      this.emit("socket", this.socket);
      setTimeout(() => {
        if (!this.destroyed) this.socket.connected();
      }, 0);
    });
  }

  setHeader(name: string, value: HeaderValue): this {
    this.headerMap.set(name.toLowerCase(), [name, value]);

    return this;
  }

  getHeader(name: string): HeaderValue | undefined {
    return this.headerMap.get(name.toLowerCase())?.[1];
  }

  hasHeader(name: string): boolean {
    return this.headerMap.has(name.toLowerCase());
  }

  removeHeader(name: string): void {
    this.headerMap.delete(name.toLowerCase());
  }

  getHeaderNames(): string[] {
    return [...this.headerMap.keys()];
  }

  getHeaders(): Record<string, HeaderValue> {
    return Object.fromEntries([...this.headerMap].map(([name, [, value]]) => [name, value]));
  }

  getRawHeaderNames(): string[] {
    return [...this.headerMap.values()].map(([name]) => name);
  }

  flushHeaders(): void {
    // Headers go with the one fetch the request makes when it ends.
  }

  setNoDelay(): void {
    // A fetch has no socket to tune.
  }

  setSocketKeepAlive(): void {
    // A fetch has no socket to tune.
  }

  /** Emits `timeout` once no reply byte has arrived for `ms` milliseconds, as Node does for an idle socket; like Node it does not end the request, which the listener may do. */
  setTimeout(ms: number, callback?: () => void): this {
    if (callback !== undefined) this.once("timeout", callback);
    this.idleMs = ms;
    this.touch();

    return this;
  }

  /** Aborts the request: `abort`, then `close`. */
  abort(): void {
    if (this.aborted) return;
    this.aborted = true;
    this.emit("abort");
    this.destroy();
  }

  /** Aborts the fetch and stops the idle timer; emits `error` when given one, then `close`. */
  override destroy(error?: Error): this {
    if (this.destroyed) return this;
    this.settled = true;
    clearTimeout(this.idleTimer);
    this.controller.abort();

    return super.destroy(error);
  }

  /** Starts the idle timer again, when one is set and the request has not finished. */
  private readonly touch = (): void => {
    clearTimeout(this.idleTimer);
    if (this.idleMs === undefined || this.idleMs <= 0 || this.settled) return;
    this.idleTimer = setTimeout(() => {
      this.emit("timeout");
    }, this.idleMs);
  };

  /** Sends the request with the body written so far: over the loopback to a server the process listens with at its socket path or loopback port, else in one fetch. A socket path nothing listens at fails as `net.connect` does. */
  private dispatch(
    socketPath: string | undefined,
    tls: Readonly<Record<string, unknown>> | undefined,
  ): void {
    if (this.destroyed) return;
    this.headersSent = true;
    const body = this.chunks.length === 0 ? undefined : Uint8Array.from(Buffer.concat(this.chunks));
    if (body !== undefined && BODILESS_METHODS.has(this.method)) {
      this.fail(new RequestError(this.target, `a ${this.method} request cannot carry a body`));

      return;
    }
    const headers = new Headers();
    for (const [name, value] of this.headerMap.values()) {
      if (CONNECTION_HEADERS.has(name.toLowerCase())) continue;
      for (const one of valuesOf(value)) headers.append(name, one);
    }
    const local = loopbackTargetOf(this.target, socketPath);
    const sent =
      local === undefined
        ? (globalThis.__NODE_HTTP_FETCH ?? globalThis.fetch)(this.target.href, {
            method: this.method,
            headers,
            redirect: "manual",
            signal: this.controller.signal,
            ...(body === undefined ? {} : { body }),
            // Bun's option, which a fetch the machine carries out honours and a browser's ignores.
            ...(tls === undefined || this.target.protocol !== "https:" ? {} : { tls }),
          })
        : loopbackExchange(local, {
            method: this.method,
            path: this.path,
            host: this.target.host,
            headers,
            body,
            signal: this.controller.signal,
          });
    sent.then(
      (response) => {
        this.respond(response);
      },
      (error: unknown) => {
        if (this.destroyed) return;
        // A loopback connection fails with Node's own error (ECONNREFUSED, ENOENT), which a caller reads as it is.
        this.fail(
          local !== undefined && error instanceof Error
            ? error
            : new RequestError(this.target, error),
        );
      },
    );
  }

  /** Hands the reply to the `response` listeners and reads its body; the idle timer stops once the body ends. */
  private respond(response: Readonly<Response>): void {
    if (this.destroyed) {
      void response.body?.cancel().catch(() => undefined);

      return;
    }
    this.touch();
    const message = new IncomingMessage(this, response);
    message.once("end", () => {
      this.settled = true;
      clearTimeout(this.idleTimer);
      queueMicrotask(() => {
        this.emit("close");
      });
    });
    this.emit("response", message);
    void message.pump(this.touch);
  }

  /** Fails the request on the next task: `error`, then `close`. */
  private fail(error: Error): void {
    this.settled = true;
    clearTimeout(this.idleTimer);
    setTimeout(() => {
      this.emit("error", error);
      this.emit("close");
    }, 0);
  }
}

/** Node's `request` for one module: a request whose protocol, unless the arguments name one, is `protocol`. */
export function requestFor(
  protocol: "http:" | "https:",
): (...args: readonly unknown[]) => ClientRequest {
  return (...args) => new ClientRequest(planOf(args, protocol));
}

/** Node's `get` for one module: a request that is ended at once, since a GET has no body. */
export function getFor(
  protocol: "http:" | "https:",
): (...args: readonly unknown[]) => ClientRequest {
  const request = requestFor(protocol);

  return (...args) => {
    const sent = request(...args);
    sent.end();

    return sent;
  };
}
