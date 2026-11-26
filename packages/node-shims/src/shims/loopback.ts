/**
 * The process's loopback: `net` servers that listen on a port or a socket path, and connections to them, inside the process's own realm. A server listening on a port of `127.0.0.1`, `localhost`, `::1` or every address is reached by a connection to that port on any loopback name; one on a path is reached by a connection to that path. Bytes written to one end of a connection are read at the other. Nothing here touches a real socket: a host that can carry connections from outside the process into a listening port (the runner's bridge to the page server) is told of each port through `globalThis.__LOOPBACK_EXPOSE`, with the way to connect to it.
 */
import { Buffer } from "buffer";
import EventEmitter from "./events.ts";
import { Duplex, type WriteCallback } from "./stream.ts";

declare global {
  /** Set by a host that can carry connections from outside the process into it: called with a port and the way to connect to it when a server starts listening there, and the function it returns is called when that server stops. */
  var __LOOPBACK_EXPOSE:
    ((port: number, open: () => LoopbackSocket | undefined) => () => void) | undefined;
}

/** The address a TCP end reports. */
export interface TcpAddress {
  address: string;
  family: string;
  port: number;
}

/** The first port handed out for a listen on port 0, the start of the ephemeral range. */
const EPHEMERAL_FROM = 49_152;
/** The last port there is. */
const MAX_PORT = 65_535;
const LOOPBACK_ADDRESS = "127.0.0.1";
const ERRNO_ADDRINUSE = -98;
const ERRNO_CONNREFUSED = -111;
const ERRNO_NOENT = -2;

/** A system error as Node reports one: its code, number, system call and where it was going. */
export class SystemError extends Error {
  readonly code: string;

  readonly errno: number;

  readonly syscall: string;

  readonly address: string | undefined;

  readonly port: number | undefined;

  constructor(
    message: string,
    fields: Readonly<{
      code: string;
      errno: number;
      syscall: string;
      address?: string;
      port?: number;
    }>,
  ) {
    super(message);
    this.code = fields.code;
    this.errno = fields.errno;
    this.syscall = fields.syscall;
    this.address = fields.address;
    this.port = fields.port;
  }
}

/** The names that stand for this machine's loopback, and the wildcard addresses a server listening on every address answers on. */
const LOOPBACK_NAMES = new Set(["127.0.0.1", "localhost", "::1", "0.0.0.0", "::", ""]);

/** Whether a host names the loopback or every address, so a connection to it on a listened port reaches that server. */
export function isLoopbackHost(host: unknown): boolean {
  return (
    host === undefined ||
    (typeof host === "string" && (LOOPBACK_NAMES.has(host) || host.startsWith("127.")))
  );
}

/** One end of a loopback connection: a duplex whose writes are the other end's reads. A socket made on its own is unconnected until `connectTo` links it to a server's end. */
export class LoopbackSocket extends Duplex {
  /** The other end, set once both exist. */
  peer: LoopbackSocket | undefined;

  connecting = false;

  remoteAddress: string | undefined;

  remotePort: number | undefined;

  localAddress: string | undefined;

  localPort: number | undefined;

  /** What `address()` reports: this end's own address, or the path for a socket path; empty before it connects. */
  #own: TcpAddress | string | Record<string, never> = {};

  #timeout: ReturnType<typeof setTimeout> | undefined;

  #timeoutMs = 0;

  constructor() {
    super({
      write: (chunk: unknown, encoding: string, callback: WriteCallback) => {
        this.#touch();
        this.peer?.push(bytesOf(chunk, encoding));
        callback();
      },
      final: (callback: () => void) => {
        this.peer?.push(null);
        callback();
      },
      read: () => undefined,
    });
    this.on("data", () => {
      this.#touch();
    });
  }

  /** Makes `peer` the other end of this one: what this end writes, `peer` reads. */
  link(peer: LoopbackSocket): this {
    this.peer = peer;

    return this;
  }

  /** Sets the addresses this end reports: its own and the other end's. */
  addressed(own: TcpAddress | string, remote: TcpAddress | string): this {
    this.#own = own;
    if (typeof own !== "string") {
      this.localAddress = own.address;
      this.localPort = own.port;
    }
    if (typeof remote !== "string") {
      this.remoteAddress = remote.address;
      this.remotePort = remote.port;
    }

    return this;
  }

  /** Connects this end to the server listening at `target` in this realm, emitting `connect` and `ready` on the next task, or `error` (ECONNREFUSED or ENOENT) and then `close` when none listens. */
  connectTo(target: Readonly<ConnectTarget>, done?: () => void): this {
    if (done !== undefined) this.once("connect", done);
    this.connecting = true;
    const server = listenerFor(target);
    if (server === undefined) {
      const error = refusedConnection(target);
      setTimeout(() => {
        // A refused connection is over before it began: Node emits the error, then close with the had-error flag.
        this.connecting = false;
        this.destroyed = true;
        this.emit("error", error);
        this.emit("close", true);
      }, 0);

      return this;
    }
    server.accept(this, target.path ?? clientAddress());
    setTimeout(() => {
      this.connecting = false;
      this.emit("connect");
      this.emit("ready");
    }, 0);

    return this;
  }

  get readyState(): string {
    return this.destroyed ? "closed" : this.connecting ? "opening" : "open";
  }

  address(): TcpAddress | string | Record<string, never> {
    return this.#own;
  }

  /** Ends both directions at once: the other end reads its end and both close. */
  override destroy(error?: Error): this {
    if (this.destroyed) return this;
    clearTimeout(this.#timeout);
    super.destroy(error);
    const { peer } = this;
    if (peer !== undefined && !peer.destroyed) {
      peer.push(null);
      peer.destroy();
    }

    return this;
  }

  /** `destroySoon`: Node's end-then-destroy. */
  destroySoon(): void {
    this.end();
    this.destroy();
  }

  /** Emits `timeout` once the connection has been idle for `ms` milliseconds; zero turns it off. */
  setTimeout(ms?: number, callback?: () => void): this {
    this.#timeoutMs = ms ?? 0;
    if (callback !== undefined) this.once("timeout", callback);
    this.#touch();

    return this;
  }

  setNoDelay(): this {
    return this;
  }

  setKeepAlive(): this {
    return this;
  }

  ref(): this {
    return this;
  }

  unref(): this {
    return this;
  }

  /** Restarts the idle timer after any traffic. */
  #touch(): void {
    clearTimeout(this.#timeout);
    if (this.#timeoutMs <= 0) return;
    this.#timeout = setTimeout(() => {
      this.emit("timeout");
    }, this.#timeoutMs);
  }
}

/** Where a server listens: a TCP port, or a socket path. */
type ListenKey = number | string;

/** The servers listening in this realm, by port or path. */
const listening = new Map<ListenKey, LoopbackServer>();

/** A port no server holds, from the ephemeral range. */
function freePort(): number {
  for (let port = EPHEMERAL_FROM; port <= MAX_PORT; port += 1) {
    if (!listening.has(port)) return port;
  }
  throw new SystemError("listen EADDRINUSE: no free port is left", {
    code: "EADDRINUSE",
    errno: ERRNO_ADDRINUSE,
    syscall: "listen",
  });
}

/** The error of a listen on a port or path a server already holds. */
function inUse(key: ListenKey): Error {
  const where = typeof key === "number" ? `${LOOPBACK_ADDRESS}:${String(key)}` : key;

  return new SystemError(`listen EADDRINUSE: address already in use ${where}`, {
    code: "EADDRINUSE",
    errno: ERRNO_ADDRINUSE,
    syscall: "listen",
  });
}

/** What `listen`'s overloaded arguments ask for: a port (with an optional host), a path, or an options object holding either, and the callback. */
interface ListenRequest {
  readonly port: number | undefined;
  readonly path: string | undefined;
  readonly host: string | undefined;
  readonly done: (() => void) | undefined;
}

/** Reads `listen`'s arguments. */
function listenRequest(args: readonly unknown[]): ListenRequest {
  const done = args.find((argument): argument is () => void => typeof argument === "function");
  const [first, second] = args;
  if (typeof first === "object" && first !== null) {
    const port: unknown = Reflect.get(first, "port");
    const path: unknown = Reflect.get(first, "path");
    const host: unknown = Reflect.get(first, "host");

    return {
      port: typeof port === "number" || typeof port === "string" ? Number(port) : undefined,
      path: typeof path === "string" ? path : undefined,
      host: typeof host === "string" ? host : undefined,
      done,
    };
  }
  if (typeof first === "string" && !/^\d+$/u.test(first)) {
    return { port: undefined, path: first, host: undefined, done };
  }

  return {
    port: first === undefined || first === null ? 0 : Number(first),
    path: undefined,
    host: typeof second === "string" ? second : undefined,
    done,
  };
}

/** What a server calls for each connection it accepts, with its end of it. */
export type ConnectionListener = (socket: LoopbackSocket) => void;

/** A `net` server in the process's loopback. A connection to its port or path emits `connection` with the server's end of it. */
export class LoopbackServer extends EventEmitter {
  listening = false;

  #key: ListenKey | undefined;

  #host = LOOPBACK_ADDRESS;

  #unexpose: (() => void) | undefined;

  readonly #open = new Set<LoopbackSocket>();

  constructor(
    options?: Readonly<Record<string, unknown>> | ConnectionListener,
    onConnection?: ConnectionListener,
  ) {
    super();
    const listener = typeof options === "function" ? options : onConnection;
    if (listener !== undefined) {
      this.on("connection", (socket: LoopbackSocket) => {
        listener(socket);
      });
    }
  }

  /** Takes the port (0 for any free one) or path it is given and emits `listening` on the next task, or `error` with EADDRINUSE when another server holds it. */
  listen(...args: readonly unknown[]): this {
    const request = listenRequest(args);
    const key: ListenKey =
      request.path ??
      (request.port === 0 || request.port === undefined ? freePort() : request.port);
    if (request.done !== undefined) this.once("listening", request.done);
    if (listening.has(key)) {
      const error = inUse(key);
      setTimeout(() => {
        this.emit("error", error);
      }, 0);

      return this;
    }
    listening.set(key, this);
    this.#key = key;
    this.#host =
      request.host === undefined || request.host === "" || request.host === "localhost"
        ? LOOPBACK_ADDRESS
        : request.host;
    this.listening = true;
    if (typeof key === "number") {
      this.#unexpose = globalThis.__LOOPBACK_EXPOSE?.(key, () => connectLoopback(key));
    }
    setTimeout(() => {
      this.emit("listening");
    }, 0);

    return this;
  }

  /** The port and address it listens on, or its path; null before it listens. */
  address(): TcpAddress | string | null {
    if (this.#key === undefined) return null;
    if (typeof this.#key === "string") return this.#key;

    return {
      address: this.#host,
      family: this.#host.includes(":") ? "IPv6" : "IPv4",
      port: this.#key,
    };
  }

  /** Stops taking connections; `close` is emitted, the callback called and the host's way in closed once the connections it has accepted have closed. */
  close(done?: (error?: Error) => void): this {
    if (this.#key !== undefined && listening.get(this.#key) === this) listening.delete(this.#key);
    this.#key = undefined;
    this.listening = false;
    const closed = (): void => {
      // The host's way in closes with the last connection, not before: a server that stops listening while it answers (an OAuth callback does) keeps the connections it has, as Node's does.
      this.#unexpose?.();
      this.#unexpose = undefined;
      setTimeout(() => {
        this.emit("close");
        done?.();
      }, 0);
    };
    if (this.#open.size === 0) closed();
    else {
      const waiting = new Set(this.#open);
      for (const socket of waiting) {
        socket.once("close", () => {
          waiting.delete(socket);
          if (waiting.size === 0) closed();
        });
      }
    }

    return this;
  }

  /** Ends every connection it has accepted. */
  closeAllConnections(): void {
    for (const socket of this.#open) socket.destroy();
  }

  getConnections(done: (error: Error | null, count: number) => void): this {
    done(null, this.#open.size);

    return this;
  }

  ref(): this {
    return this;
  }

  unref(): this {
    return this;
  }

  override setMaxListeners(): this {
    return this;
  }

  /** Takes a connection to it from `near`, the client's end: makes the server's end, links the two and hands the server's end to `connection` listeners. */
  accept(near: LoopbackSocket, remote: TcpAddress | string): void {
    const own = this.address() ?? LOOPBACK_ADDRESS;
    const far = new LoopbackSocket().addressed(own, remote).link(near);
    near.addressed(remote, own).link(far);
    this.#open.add(far);
    far.once("close", () => this.#open.delete(far));
    this.emit("connection", far);
  }
}

/** The counter for the ports a client end reports. */
let clientPorts = EPHEMERAL_FROM;

/** Where a connection was asked to go. */
export interface ConnectTarget {
  readonly path: string | undefined;
  readonly host: string | undefined;
  readonly port: number | undefined;
}

/** The server a connection to `target` reaches in this realm, if one listens there. */
export function listenerFor(target: Readonly<ConnectTarget>): LoopbackServer | undefined {
  if (target.path !== undefined) return listening.get(target.path);
  if (target.port === undefined || !isLoopbackHost(target.host)) return undefined;

  return listening.get(target.port);
}

/** The error of a connection nothing answers: ENOENT for a path, ECONNREFUSED for a port. */
export function refusedConnection(target: Readonly<ConnectTarget>): Error {
  if (target.path !== undefined) {
    return new SystemError(`connect ENOENT ${target.path}`, {
      code: "ENOENT",
      errno: ERRNO_NOENT,
      syscall: "connect",
      address: target.path,
    });
  }
  const address = target.host === undefined || target.host === "" ? LOOPBACK_ADDRESS : target.host;

  return new SystemError(`connect ECONNREFUSED ${address}:${String(target.port)}`, {
    code: "ECONNREFUSED",
    errno: ERRNO_CONNREFUSED,
    syscall: "connect",
    address,
    ...(target.port === undefined ? {} : { port: target.port }),
  });
}

/** The next address a client end reports, a port from the ephemeral range. */
function clientAddress(): TcpAddress {
  clientPorts = clientPorts >= MAX_PORT ? EPHEMERAL_FROM : clientPorts + 1;

  return { address: LOOPBACK_ADDRESS, family: "IPv4", port: clientPorts };
}

/** A chunk written to a socket, as bytes: a string in its encoding (UTF-8 when it names none), anything else as the bytes it holds. */
function bytesOf(chunk: unknown, encoding: string): Buffer {
  if (typeof chunk === "string") {
    return Buffer.from(chunk, Buffer.isEncoding(encoding) ? encoding : "utf8");
  }
  if (chunk instanceof Uint8Array) return Buffer.from(chunk);
  throw new TypeError("a socket takes a string, a Buffer or a Uint8Array");
}

/**
 * Opens a connection to the server listening on `port` in this realm, for a host that carries a connection from outside the process (see the module comment). Returns the client's end, or undefined when no server listens there.
 */
export function connectLoopback(port: number): LoopbackSocket | undefined {
  const server = listening.get(port);
  if (server === undefined) return undefined;
  const near = new LoopbackSocket();
  server.accept(near, clientAddress());

  return near;
}
