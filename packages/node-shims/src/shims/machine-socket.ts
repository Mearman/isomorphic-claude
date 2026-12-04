/**
 * A Node-style duplex socket backed by a provider's `net` capability (`connect`, `read`, `write`, `close`), for a run whose machine makes connections of its own (`hostInfo().network === true`). Writes before the connection id is allocated are queued and flushed in order once connected; incoming bytes are polled with adaptive backoff and pushed into the readable stream.
 */
import { Buffer } from "buffer";
import type { NetTarget, TlsOptions } from "providers-contract/operations.ts";
import type { AsyncNet } from "providers-contract/provider.ts";
import { SystemError } from "./loopback.ts";
import { Duplex, type WriteCallback } from "./stream.ts";

/** Adaptive polling delays while reading from the provider's connection. */
const FIRST_POLL_MS = 1;
const LONGEST_POLL_MS = 25;
const BACKOFF_FACTOR = 2;

/** POSIX errno codes for common connection errors when Node's code is returned without an errno. */
const ERRNO_CONNREFUSED = -111;
const ERRNO_NOENT = -2;
const ERRNO_IO = -5;

/** A queued outbound write waiting for `net.connect` to return its connection id. */
interface PendingWrite {
  readonly data: Uint8Array<ArrayBuffer>;
  readonly end: boolean;
  readonly done: WriteCallback;
}

/** Converts a write chunk to a plain `Uint8Array<ArrayBuffer>` for the provider contract. */
function bytesOf(chunk: unknown, encoding: string): Uint8Array<ArrayBuffer> {
  if (typeof chunk === "string") {
    return Uint8Array.from(Buffer.from(chunk, Buffer.isEncoding(encoding) ? encoding : "utf8"));
  }
  if (chunk instanceof Uint8Array) return Uint8Array.from(chunk);
  throw new TypeError("a socket takes a string, a Buffer or a Uint8Array");
}

/** Maps a provider failure to a `SystemError` carrying Node's error code and target metadata. */
function socketError(
  failure: Readonly<{ code: string; message: string }>,
  target: Readonly<NetTarget>,
): SystemError {
  const errno =
    failure.code === "ECONNREFUSED"
      ? ERRNO_CONNREFUSED
      : failure.code === "ENOENT"
        ? ERRNO_NOENT
        : ERRNO_IO;

  return new SystemError(failure.message, {
    code: failure.code,
    errno,
    syscall: "connect",
    address: target.kind === "tcp" ? target.host : target.path,
    ...(target.kind === "tcp" ? { port: target.port } : {}),
  });
}

/** Resolves after `ms` milliseconds. */
async function pause(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** A duplex stream bridged to one `provider.net` connection. */
export class MachineSocket extends Duplex {
  connecting = true;

  readonly encrypted: boolean;

  readonly remoteAddress: string | undefined;

  readonly remotePort: number | undefined;

  readonly #net: Readonly<AsyncNet>;

  readonly #target: Readonly<NetTarget>;

  readonly #tls: Readonly<TlsOptions> | undefined;

  readonly #pending: PendingWrite[] = [];

  #id: string | undefined;

  #closed = false;

  #writing = false;

  #timeout: ReturnType<typeof setTimeout> | undefined;

  #timeoutMs = 0;

  constructor(
    net: Readonly<AsyncNet>,
    target: Readonly<NetTarget>,
    tls?: Readonly<TlsOptions>,
    done?: () => void,
  ) {
    super({
      write: (chunk: unknown, encoding: string, callback: WriteCallback) => {
        this.#touch();
        this.#enqueue({ data: bytesOf(chunk, encoding), end: false, done: callback });
      },
      final: (callback: () => void) => {
        this.#enqueue({ data: new Uint8Array(0), end: true, done: callback });
      },
      read: () => undefined,
    });
    this.#net = net;
    this.#target = target;
    this.#tls = tls;
    this.encrypted = tls !== undefined;
    if (target.kind === "tcp") {
      this.remoteAddress = target.host;
      this.remotePort = target.port;
    }
    if (done !== undefined) this.once(this.encrypted ? "secureConnect" : "connect", done);
    this.on("data", () => {
      this.#touch();
    });
    void this.#run();
  }

  /** Reads `#closed` through a method so TypeScript does not narrow it across `await`. */
  #isClosed(): boolean {
    return this.#closed;
  }

  get readyState(): string {
    return this.destroyed || this.#closed ? "closed" : this.connecting ? "opening" : "open";
  }

  get pending(): boolean {
    return this.connecting;
  }

  override destroy(error?: Error): this {
    if (this.destroyed) return this;
    clearTimeout(this.#timeout);
    this.#closed = true;
    this.connecting = false;
    this.#failPending(error ?? new Error("socket is closed"));
    const id = this.#id;
    if (id !== undefined) {
      void this.#net.close({ id }).catch(() => undefined);
    }

    return super.destroy(error);
  }

  destroySoon(): void {
    if (this.destroyed || this.#closed) return;
    if (!this.writable) {
      this.destroy();

      return;
    }
    this.once("finish", () => {
      this.destroy();
    });
    this.end();
  }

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

  #touch(): void {
    clearTimeout(this.#timeout);
    if (this.#timeoutMs <= 0) return;
    this.#timeout = setTimeout(() => {
      this.emit("timeout");
    }, this.#timeoutMs);
  }

  #enqueue(item: PendingWrite): void {
    if (this.#closed || this.destroyed) {
      item.done(new Error("socket is closed"));

      return;
    }
    this.#pending.push(item);
    void this.#flush();
  }

  async #flush(): Promise<void> {
    if (this.#writing || this.#id === undefined) return;
    this.#writing = true;
    try {
      await this.#drainPending(this.#id);
    } finally {
      this.#writing = false;
    }
  }

  async #drainPending(id: string): Promise<void> {
    if (this.#isClosed()) return;
    const next = this.#pending.shift();
    if (next === undefined) return;
    try {
      await this.#net.write({ id, data: next.data, end: next.end });
      next.done();
    } catch (error) {
      next.done(error instanceof Error ? error : new Error(String(error)));
    }
    await this.#drainPending(id);
  }

  #failPending(error: Error): void {
    for (const item of this.#pending.splice(0)) item.done(error);
  }

  async #run(): Promise<void> {
    let id: string;
    try {
      const opened = await this.#net.connect({
        target: this.#target,
        ...(this.#tls === undefined ? {} : { tls: this.#tls }),
      });
      id = opened.id;
    } catch (error) {
      if (this.#isClosed()) return;
      const err = error instanceof Error ? error : new Error(String(error));
      this.#finishWithError(err);

      return;
    }
    if (this.#isClosed()) {
      void this.#net.close({ id }).catch(() => undefined);

      return;
    }
    this.#id = id;
    void this.#flush();
    await this.#poll(id);
  }

  async #poll(id: string, cursor = 0, delay = FIRST_POLL_MS, announced = false): Promise<void> {
    if (this.#isClosed()) return;
    let read: Awaited<ReturnType<AsyncNet["read"]>>;
    try {
      read = await this.#net.read({ id, cursor });
    } catch (error) {
      if (!this.#isClosed()) {
        this.#finishWithError(error instanceof Error ? error : new Error(String(error)));
      }

      return;
    }
    if (this.#isClosed()) return;
    const openedNow =
      !announced &&
      (read.state === "open" || (read.error === null && (read.data.length > 0 || read.end)));
    if (openedNow) {
      this.connecting = false;
      this.emit("connect");
      this.emit("ready");
      if (this.encrypted) this.emit("secureConnect");
    }
    if (read.data.length > 0) {
      this.push(Buffer.from(read.data));
    }
    if (read.error !== null) {
      const err = socketError(read.error, this.#target);
      void this.#net.close({ id }).catch(() => undefined);
      this.#finishWithError(err);

      return;
    }
    if (read.end || read.state === "closed") {
      this.#closed = true;
      clearTimeout(this.#timeout);
      void this.#net.close({ id }).catch(() => undefined);
      this.push(null);

      return;
    }
    const nextDelay =
      read.data.length > 0 ? FIRST_POLL_MS : Math.min(delay * BACKOFF_FACTOR, LONGEST_POLL_MS);
    await pause(nextDelay);
    await this.#poll(id, read.cursor, nextDelay, announced || openedNow);
  }

  #finishWithError(error: Error): void {
    this.#closed = true;
    this.connecting = false;
    this.destroyed = true;
    clearTimeout(this.#timeout);
    this.#failPending(error);
    this.emit("error", error);
    this.emit("close", true);
  }
}

/**
 * Opens a `MachineSocket` over `net` to `target`, optionally wrapped in TLS.
 */
export function openMachineSocket(
  net: Readonly<AsyncNet>,
  target: Readonly<NetTarget>,
  tls?: Readonly<TlsOptions>,
  done?: () => void,
): MachineSocket {
  return new MachineSocket(net, target, tls, done);
}
