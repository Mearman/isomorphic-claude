/**
 * The objects of the `fs` shim that stand in for operating system handles: the file handle of `fs.promises.open` and the two file streams. They hold no tree state of their own: the operations they need are passed in by the `fs` module, which owns them.
 */
import type { Buffer } from "buffer";
import EventEmitter from "../events.ts";
import type { ReadOptions, WriteData } from "./node-api.ts";
import { optionEncoding, output, toBytes } from "./node-api.ts";

/** The descriptor operations a file handle forwards to; `S` is the Stats type of the module that owns them. */
export interface HandleOps<S> {
  fstat: (fd: number) => S;
  read: (
    fd: number,
    buffer: Uint8Array,
    offset: number | undefined,
    length: number | undefined,
    position: number | null | undefined,
  ) => number;
  write: (fd: number, data: string | Uint8Array) => number;
  truncate: (fd: number, length: number) => void;
  close: (fd: number) => void;
  /** Every byte of the descriptor's file, from the start. */
  readAll: (fd: number) => Uint8Array;
  /** Writes bytes at the descriptor's position. */
  writeBytes: (fd: number, bytes: Uint8Array) => void;
  /** Sets the descriptor's access and modification times, in seconds or as dates. */
  utimes: (fd: number, atime: number | Date, mtime: number | Date) => void;
}

/** A handle on an open file, as `fs.promises.open` returns. */
export class FileHandle<S> {
  fd: number;

  private readonly ops: HandleOps<S>;

  constructor(fd: number, ops: Readonly<HandleOps<S>>) {
    this.fd = fd;
    this.ops = ops;
  }

  async readFile(options?: ReadOptions): Promise<Buffer | string> {
    return Promise.resolve(output(this.ops.readAll(this.fd), optionEncoding(options)));
  }

  async stat(): Promise<S> {
    return Promise.resolve(this.ops.fstat(this.fd));
  }

  async read(
    buffer: Uint8Array,
    offset?: number,
    length?: number,
    position?: number | null,
  ): Promise<{ bytesRead: number; buffer: Uint8Array }> {
    return Promise.resolve({
      bytesRead: this.ops.read(this.fd, buffer, offset, length, position),
      buffer,
    });
  }

  async write(
    data: string | Uint8Array,
  ): Promise<{ bytesWritten: number; buffer: string | Uint8Array }> {
    return Promise.resolve({ bytesWritten: this.ops.write(this.fd, data), buffer: data });
  }

  async writeFile(data: WriteData): Promise<void> {
    this.ops.writeBytes(this.fd, toBytes(data));

    return Promise.resolve();
  }

  async close(): Promise<void> {
    this.ops.close(this.fd);

    return Promise.resolve();
  }

  async sync(): Promise<void> {
    return Promise.resolve();
  }

  async datasync(): Promise<void> {
    return Promise.resolve();
  }

  async chmod(): Promise<void> {
    return Promise.resolve();
  }

  async chown(): Promise<void> {
    return Promise.resolve();
  }

  async utimes(atime: number | Date, mtime: number | Date): Promise<void> {
    this.ops.utimes(this.fd, atime, mtime);

    return Promise.resolve();
  }

  async truncate(length = 0): Promise<void> {
    this.ops.truncate(this.fd, length);

    return Promise.resolve();
  }

  async appendFile(data: WriteData): Promise<void> {
    this.ops.writeBytes(this.fd, toBytes(data));

    return Promise.resolve();
  }

  async readdir(): Promise<never[]> {
    return Promise.resolve([]);
  }

  async [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}

/** What the file streams are: an emitter with the few stream methods the callers use. */
class FakeStream extends EventEmitter {
  /** Not a real stream: nothing to release. */
  destroy = (): void => undefined;
}

/** A readable file: the content is read when the stream is created, then emitted on the next tick as one `data` chunk followed by `end` and `close`. */
export class ReadStream extends FakeStream {
  /** Writes the whole file to `writer` and ends it; returns `writer`. */
  pipe = <W extends { write: (chunk: Buffer) => unknown; end?: () => unknown }>(writer: W): W => {
    writer.write(this.content);
    writer.end?.();

    return writer;
  };

  private readonly content: Buffer;

  constructor(content: Buffer) {
    super();
    this.content = content;
    globalThis.process.nextTick(() => {
      this.emit("open");
      this.emit("data", this.content);
      this.emit("end");
      this.emit("close");
    });
  }
}

/** A writable file: each write appends to the file at once; `end` emits `finish` and `close` on the next tick. */
export class WriteStream extends FakeStream {
  write = (data: WriteData, encodingOrDone?: unknown, maybeDone?: unknown): boolean => {
    this.append(data);
    const done = typeof encodingOrDone === "function" ? encodingOrDone : maybeDone;
    if (typeof done === "function") Reflect.apply(done, undefined, []);

    return true;
  };

  end = (dataOrDone?: unknown, maybeDone?: unknown): void => {
    if (typeof dataOrDone === "string" || dataOrDone instanceof Uint8Array) this.append(dataOrDone);
    globalThis.process.nextTick(() => {
      this.emit("finish");
      this.emit("close");
    });
    const done = typeof dataOrDone === "function" ? dataOrDone : maybeDone;
    if (typeof done === "function") Reflect.apply(done, undefined, []);
  };

  private readonly append: (data: WriteData) => void;

  constructor(append: (data: WriteData) => void) {
    super();
    this.append = append;
  }
}
