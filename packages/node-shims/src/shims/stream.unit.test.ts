import nodeStream from "node:stream";
import { describe, expect, it } from "vitest";
import { WriteStream as FsWriteStream } from "./fs/handles.ts";
import * as shim from "./stream.ts";

/** Where a script records what it saw. */
interface Log {
  push: (...items: readonly unknown[]) => number;
}

type Impl = typeof shim | typeof nodeStream;

/** Runs a script against a stream implementation and returns the log of what the streams did, so the shim can be compared with Node's. */
type Script = (stream: Impl, log: Readonly<Log>) => Promise<void>;

async function run(script: Script, stream: Impl): Promise<unknown[]> {
  const log: unknown[] = [];
  await script(stream, log);

  return log;
}

/** Checks that the shim and Node log the same thing for a script. */
async function expectSameAsNode(script: Script): Promise<void> {
  const [mine, node] = await Promise.all([run(script, shim), run(script, nodeStream)]);
  expect(mine).toEqual(node);
}

/** Resolves on the next macrotask, after every pending microtask. */
async function settle(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

describe("Readable", () => {
  it("emits data, end and close in order as Node does", async () => {
    await expectSameAsNode(async (stream, log) => {
      const readable = new stream.Readable({ read: () => undefined });
      readable.on("data", (chunk: unknown) => log.push(["data", String(chunk)]));
      readable.on("end", () => log.push("end"));
      readable.on("close", () => log.push("close"));
      readable.push("a");
      readable.push("b");
      readable.push(null);
      await settle();
    });
  });

  it("turns a web stream into a readable of its chunks, as Node does", async () => {
    await expectSameAsNode(async (stream, log) => {
      const web = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("a"));
          controller.enqueue(new TextEncoder().encode("b"));
          controller.close();
        },
      });
      const readable = stream.Readable.fromWeb(web as never);
      readable.on("data", (chunk: unknown) => log.push(["data", String(chunk)]));
      readable.on("end", () => log.push("end"));
      await settle();
      await settle();
    });
  });

  it("decodes chunks with setEncoding and keeps objects in object mode", async () => {
    await expectSameAsNode(async (stream, log) => {
      const text = new stream.Readable({ read: () => undefined });
      text.setEncoding("utf8");
      text.on("data", (chunk: unknown) => log.push(typeof chunk, chunk));
      text.push("héllo");
      text.push(null);
      const objects = stream.Readable.from([{ a: 1 }, { b: 2 }]);
      objects.on("data", (chunk: unknown) => log.push(chunk));
      await settle();
    });
  });

  it("iterates asynchronously until the end", async () => {
    await expectSameAsNode(async (stream, log) => {
      const readable = new stream.Readable({ read: () => undefined });
      setTimeout(() => {
        readable.push("1");
        readable.push("2");
        readable.push(null);
      }, 1);
      let text = "";
      for await (const chunk of readable) text += String(chunk);
      log.push(text);
    });
  });

  it("stops the async iteration when the stream errors", async () => {
    const readable = new shim.Readable({ read: () => undefined });
    setTimeout(() => {
      readable.push("x");
    }, 1);
    setTimeout(() => {
      readable.destroy(new Error("boom"));
    }, 5);
    const seen: string[] = [];
    for await (const chunk of readable) seen.push(String(chunk));
    expect(seen).toEqual(["x"]);
  });

  it("holds chunks while paused and delivers them on resume", async () => {
    const readable = new shim.Readable({ read: () => undefined });
    const seen: string[] = [];
    readable.pause();
    readable.on("data", (chunk: unknown) => seen.push(String(chunk)));
    readable.push("a");
    await settle();
    expect(seen).toEqual([]);
    readable.resume();
    await settle();
    expect(seen).toEqual(["a"]);
  });

  it("tells a readable listener of each push, so a loop that calls read() sees later bytes", async () => {
    const readable = new shim.Readable({ read: () => undefined });
    const seen: string[] = [];
    readable.setEncoding("utf8");
    readable.on("readable", () => {
      let chunk = readable.read();
      while (chunk !== null) {
        seen.push(typeof chunk === "string" ? chunk : "<bytes>");
        chunk = readable.read();
      }
    });
    await Promise.resolve();
    readable.push(Buffer.from("a"));
    await Promise.resolve();
    await Promise.resolve();
    readable.push(Buffer.from("b"));
    await Promise.resolve();
    await Promise.resolve();

    expect(seen).toEqual(["a", "b"]);
  });

  it("returns strings from read() once an encoding is set, and the bytes before that", () => {
    const readable = new shim.Readable({ read: () => undefined });
    readable.push(Buffer.from("x"));
    readable.push(Buffer.from("y"));

    expect(readable.read()).toEqual(Buffer.from("x"));
    readable.setEncoding("utf8");
    expect(readable.read()).toBe("y");
  });

  it("returns buffered chunks from read() and null when empty", () => {
    const readable = new shim.Readable({ read: () => undefined });
    readable.push("a");
    expect(String(readable.read())).toBe("a");
    expect(readable.read()).toBeNull();
  });

  it("asks the read option for more while flowing and not ended", async () => {
    let reads = 0;
    const readable = new shim.Readable({
      read() {
        reads += 1;
        if (reads === 1) this.push("x");
        else this.push(null);
      },
    });
    const seen: string[] = [];
    readable.on("data", (chunk: unknown) => seen.push(String(chunk)));
    await settle();
    expect(seen).toEqual(["x"]);
    expect(reads).toBe(2);
  });
});

describe("Writable", () => {
  it("consumes writes in order and emits finish then close as Node does", async () => {
    await expectSameAsNode(async (stream, log) => {
      const writable = new stream.Writable({
        write(chunk: unknown, _encoding: string, callback: () => void) {
          log.push(["write", String(chunk)]);
          callback();
        },
      });
      writable.on("finish", () => log.push("finish"));
      writable.on("close", () => log.push("close"));
      writable.write("x");
      writable.end("y");
      await settle();
    });
  });

  it("calls the callback of end on finish", async () => {
    await expectSameAsNode(async (stream, log) => {
      const writable = new stream.Writable({
        write(_chunk: unknown, _encoding: string, callback: () => void) {
          callback();
        },
      });
      writable.end(() => {
        log.push("ended");
      });
      await settle();
    });
  });

  it("runs the final option before finish", async () => {
    const log: string[] = [];
    const writable = new shim.Writable({
      final(callback) {
        log.push("final");
        callback();
      },
    });
    writable.on("finish", () => log.push("finish"));
    writable.end();
    await settle();
    expect(log).toEqual(["final", "finish"]);
    expect(writable.writable).toBe(false);
  });

  it("emits error when a write callback fails", async () => {
    const failure = new Error("bad write");
    const writable = new shim.Writable({
      write(_chunk, _encoding, callback) {
        callback(failure);
      },
    });
    const errors: Error[] = [];
    writable.on("error", (error: Error) => errors.push(error));
    writable.write("x");
    await settle();
    expect(errors).toEqual([failure]);
  });
});

describe("Transform and PassThrough", () => {
  it("transforms and flushes as Node does", async () => {
    await expectSameAsNode(async (stream, log) => {
      const transform = new stream.Transform({
        transform(
          chunk: unknown,
          _encoding: string,
          callback: (error: null, data: string) => void,
        ) {
          callback(null, String(chunk).toUpperCase());
        },
        flush(callback: (error: null, data: string) => void) {
          callback(null, "!");
        },
      });
      transform.on("data", (chunk: unknown) => log.push(["data", String(chunk)]));
      transform.on("end", () => log.push("end"));
      transform.write("ab");
      transform.end("cd");
      await settle();
    });
  });

  it("passes chunks through unchanged", async () => {
    await expectSameAsNode(async (stream, log) => {
      const passThrough = new stream.PassThrough();
      passThrough.on("data", (chunk: unknown) => log.push(String(chunk)));
      passThrough.write("one");
      passThrough.end("two");
      await settle();
    });
  });
});

describe("pipe, pipeline and finished", () => {
  it("pipes a readable through a transform into a writable", async () => {
    await expectSameAsNode(async (stream, log) => {
      const source = new stream.Readable({ read: () => undefined });
      const upper = new stream.Transform({
        transform(
          chunk: unknown,
          _encoding: string,
          callback: (error: null, data: string) => void,
        ) {
          callback(null, String(chunk).toUpperCase());
        },
      });
      const sink = new stream.Writable({
        write(chunk: unknown, _encoding: string, callback: () => void) {
          log.push(String(chunk));
          callback();
        },
      });
      const done = new Promise<void>((resolve, reject) => {
        const callback = (error?: Error | null): void => {
          if (error) reject(error);
          else resolve();
        };
        // Reflect.apply because the two pipeline signatures have no common call form.
        Reflect.apply(stream.pipeline, stream, [source, upper, sink, callback]);
      });
      source.push("ab");
      source.push("cd");
      source.push(null);
      await done;
      log.push("done");
    });
  });

  it("reports the error of an earlier stream to the pipeline callback", async () => {
    const source = new shim.Readable({ read: () => undefined });
    const sink = new shim.PassThrough();
    const failure = new Error("source failed");
    const result = new Promise<Error | null | undefined>((resolve) => {
      shim.pipeline(source, sink, resolve);
    });
    source.emit("error", failure);
    sink.end();
    expect(await result).toBe(failure);
  });

  it("calls finished once, with the error of a destroyed stream", async () => {
    const failure = new Error("gone");
    const readable = new shim.Readable({ read: () => undefined });
    const calls: unknown[] = [];
    shim.finished(readable, (error) => {
      calls.push(error);
    });
    readable.on("error", () => undefined);
    readable.destroy(failure);
    await settle();
    expect(calls).toEqual([failure]);
  });

  it("calls finished without an error after a clean end", async () => {
    const writable = new shim.Writable();
    const calls: unknown[] = [];
    shim.finished(writable, {}, (error) => {
      calls.push(error);
    });
    writable.end();
    await settle();
    expect(calls).toEqual([undefined]);
  });

  it("resolves and rejects the promise forms", async () => {
    const source = shim.Readable.from(["a", "b"]);
    const chunks: unknown[] = [];
    const sink = new shim.Writable({
      write(chunk, _encoding, callback) {
        chunks.push(String(chunk));
        callback();
      },
    });
    await shim.promises.pipeline(source, sink);
    expect(chunks).toEqual(["a", "b"]);
    const broken = new shim.Readable({ read: () => undefined });
    const finishing = shim.promises.finished(broken);
    broken.on("error", () => undefined);
    broken.destroy(new Error("nope"));
    await expect(finishing).rejects.toThrow("nope");
  });

  it("supports pipeline options with AbortSignal and array form without treating options as a stream", async () => {
    const controller = new AbortController();
    const chunks: string[] = [];
    const sink = new shim.Writable({
      write(chunk, _encoding, callback) {
        chunks.push(String(chunk));
        callback();
      },
    });
    await shim.promises.pipeline(shim.Readable.from(["hello"]), sink, {
      signal: controller.signal,
    });
    expect(chunks).toEqual(["hello"]);

    const arrayChunks: string[] = [];
    const arraySink = new shim.Writable({
      write(chunk, _encoding, callback) {
        arrayChunks.push(String(chunk));
        callback();
      },
    });
    await shim.promises.pipeline([shim.Readable.from(["array"]), arraySink]);
    expect(arrayChunks).toEqual(["array"]);

    const abortController = new AbortController();
    const stalledSource = new shim.Readable({ read: () => undefined });
    stalledSource.on("error", () => undefined);
    const stalledSink = new shim.PassThrough();
    stalledSink.on("error", () => undefined);
    const pending = shim.promises.pipeline(stalledSource, stalledSink, {
      signal: abortController.signal,
    });
    abortController.abort(new Error("aborted pipeline"));
    await expect(pending).rejects.toThrow("aborted pipeline");
  });

  it("supports finished with AbortSignal and handles non-EventEmitter objects without throwing", async () => {
    const controller = new AbortController();
    const open = new shim.Readable({ read: () => undefined });
    const wait = shim.promises.finished(open, { signal: controller.signal });
    controller.abort(new Error("finished aborted"));
    await expect(wait).rejects.toThrow("finished aborted");

    await expect(shim.promises.finished({})).resolves.toBeUndefined();
  });

  it("pipes into EventEmitter writables such as fs.WriteStream without a .pipe method", async () => {
    const decoder = new TextDecoder();
    const textOf = (chunk: string | ArrayBuffer | ArrayBufferView): string =>
      typeof chunk === "string" ? chunk : decoder.decode(chunk);
    const written: string[] = [];
    const fileSink = new FsWriteStream((chunk) => {
      written.push(textOf(chunk));
    });
    const source = shim.Readable.from(["alpha-", "beta"]);
    await shim.promises.pipeline(source, fileSink);
    expect(written.join("")).toBe("alpha-beta");

    const fromWebWritten: string[] = [];
    const webSink = new FsWriteStream((chunk) => {
      fromWebWritten.push(textOf(chunk));
    });
    async function* chunks(): AsyncGenerator<Uint8Array> {
      await Promise.resolve();
      yield new TextEncoder().encode("zip-");
      yield new TextEncoder().encode("bytes");
    }
    await shim.promises.pipeline(chunks(), webSink);
    expect(fromWebWritten.join("")).toBe("zip-bytes");
  });

  it("propagates errors from an AsyncIterable pipeline source", async () => {
    async function* failing(): AsyncGenerator<string> {
      await Promise.resolve();
      yield "part";
      throw new Error("iterable boom");
    }
    const sink = new shim.Writable();
    await expect(shim.promises.pipeline(failing(), sink)).rejects.toThrow("iterable boom");
  });
});

describe("destroy", () => {
  it("emits error then close in a microtask and only once", async () => {
    await expectSameAsNode(async (stream, log) => {
      const readable = new stream.Readable({ read: () => undefined });
      readable.on("error", (error: Error) => log.push(["error", error.message]));
      readable.on("close", () => log.push("close"));
      readable.destroy(new Error("x"));
      readable.destroy(new Error("y"));
      log.push(readable.destroyed);
      await settle();
    });
  });
});

describe("module surface", () => {
  it("exposes the classes and helpers on the default export too", () => {
    expect(shim.default.Readable).toBe(shim.Readable);
    expect(shim.default.pipeline).toBe(shim.pipeline);
    expect(shim.default.promises).toBe(shim.promises);
    expect(shim.default.Stream).toBe(shim.Stream);
    expect(shim.isDisturbed()).toBe(false);
    expect(shim._isArrayBufferView(new Uint8Array(1))).toBe(true);
    expect(shim._uint8ArrayToBuffer(new Uint8Array([1, 2])).length).toBe(2);
    expect(shim.isReadable(new shim.Readable())).toBe(true);
    expect(shim.isReadable(null)).toBe(false);
  });
});

/** Puts each of `methods` on `stream` itself, where Node and the shim look a subclass's methods up. */
function withMethods<S extends object>(stream: S, methods: Readonly<Record<string, unknown>>): S {
  for (const [name, method] of Object.entries(methods)) Reflect.set(stream, name, method);

  return stream;
}

describe("the methods a subclass defines in Node's way", () => {
  // Each method is put on the stream itself, where Node and the shim look it up as they look up a subclass's, so one script runs against both.
  it("consumes the chunks with _write and finishes through _final, as Node does", async () => {
    await expectSameAsNode(async (stream, log) => {
      const sink = withMethods(new stream.Writable(), {
        _write(chunk: unknown, _encoding: string, callback: () => void): void {
          log.push(["write", String(chunk)]);
          callback();
        },
        _final(callback: () => void): void {
          log.push("final");
          callback();
        },
      });
      sink.on("finish", () => log.push("finish"));
      sink.write("a");
      sink.end("b");
      await settle();
    });
  });

  it("hands a stream that has only _writev its chunks in a list, as Node does", async () => {
    await expectSameAsNode(async (stream, log) => {
      const sink = withMethods(new stream.Writable(), {
        _writev(chunks: readonly { chunk: unknown }[], callback: () => void): void {
          log.push(["writev", chunks.map(({ chunk }) => String(chunk))]);
          callback();
        },
      });
      sink.on("finish", () => log.push("finish"));
      sink.end("x");
      await settle();
    });
  });

  it("runs _destroy and emits the error it calls back with, then close, as Node does", async () => {
    await expectSameAsNode(async (stream, log) => {
      const sink = withMethods(new stream.Writable(), {
        _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
          log.push(["destroy", String(error?.message)]);
          callback(new Error("reported"));
        },
      });
      sink.on("error", (error: Error) => log.push(["error", error.message]));
      sink.on("close", () => log.push("close"));
      sink.destroy(new Error("given"));
      await settle();
    });
  });

  it("runs a Readable's destroy option, as Node does", async () => {
    await expectSameAsNode(async (stream, log) => {
      const source = new stream.Readable({
        read: () => undefined,
        destroy(_error, callback) {
          log.push("option");
          callback(null);
        },
      });
      source.on("close", () => log.push("close"));
      source.destroy();
      await settle();
    });
  });
});

describe("a stream initialised in Node's older way", () => {
  it("works when a constructor that inherits from Writable calls it on itself, as Node's does", async () => {
    await expectSameAsNode(async (stream, log) => {
      /** A writable in follow-redirects' style: a plain constructor, `Writable.call(this)` and the prototype set by hand. */
      const Writable = stream === shim ? shim.nodeStreams.Writable : stream.Writable;
      function Legacy(this: object): void {
        Reflect.apply(Writable, this, []);
      }
      Object.setPrototypeOf(Legacy.prototype, stream.Writable.prototype);
      Reflect.set(
        Legacy.prototype,
        "_write",
        function write(chunk: unknown, _encoding: string, callback: () => void) {
          log.push(["write", String(chunk)]);
          callback();
        },
      );
      const sink: unknown = Reflect.construct(Legacy, []);
      if (!(sink instanceof stream.Writable)) throw new Error("not a writable");
      sink.on("finish", () => log.push("finish"));
      sink.end("x");
      await settle();
    });
  });

  it("lets Writable initialise a duplex it is called on, as Node's does", async () => {
    await expectSameAsNode(async (stream, log) => {
      const Writable = stream === shim ? shim.nodeStreams.Writable : stream.Writable;
      const duplex = new stream.Duplex({ read: () => undefined });
      log.push(Reflect.apply(Writable, duplex, []) === undefined);
      log.push(duplex instanceof stream.Duplex);
      await settle();
    });
  });

  it("returns a new stream when called on no stream, as Node's does", async () => {
    await expectSameAsNode(async (stream, log) => {
      const made: unknown = Reflect.apply(
        stream === shim ? shim.nodeStreams.Writable : stream.Writable,
        undefined,
        [],
      );
      log.push(made instanceof stream.Writable);
      await settle();
    });
  });
});
