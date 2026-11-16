import nodeConsumers from "node:stream/consumers";
import nodeStream from "node:stream";
import nodeTimers from "node:timers/promises";
import { describe, expect, it } from "vitest";
import * as shim from "./promises.ts";
import { Readable, Writable } from "./stream.ts";

/** A readable of the given text chunks, made by the shim or by Node. */
const textChunks = ['{"a":', "1}"];

describe("stream/promises", () => {
  it("resolves pipeline when the last stream finishes and rejects finished on an error", async () => {
    const seen: string[] = [];
    await shim.streamPromises.pipeline(
      Readable.from(["a", "b"]),
      new Writable({
        write(chunk, _encoding, callback) {
          seen.push(String(chunk));
          callback();
        },
      }),
    );
    expect(seen).toEqual(["a", "b"]);
    const broken = new Readable({ read: () => undefined });
    const waiting = shim.streamPromises.finished(broken);
    broken.on("error", () => undefined);
    broken.destroy(new Error("gone"));
    await expect(waiting).rejects.toThrow("gone");
  });
});

describe("timers/promises", () => {
  it("resolves the value after the delay as Node does", async () => {
    expect(await shim.timersPromises.setTimeout(1, "v")).toBe(await nodeTimers.setTimeout(1, "v"));
    expect(await shim.timersPromises.setImmediate("w")).toBe(await nodeTimers.setImmediate("w"));
    await shim.timersPromises.scheduler.wait(1);
    await shim.timersPromises.scheduler.yield();
  });

  it("yields its value repeatedly and stops when returned", async () => {
    const iterator = shim.timersPromises.setInterval(1, "tick");
    expect((await iterator.next()).value).toBe("tick");
    expect((await iterator.next()).value).toBe("tick");
    expect((await iterator.return?.())?.done).toBe(true);
  });
});

describe("stream/consumers", () => {
  it("reads a whole stream as Node's consumers do", async () => {
    const chunks = (): AsyncIterable<unknown> => nodeStream.Readable.from(textChunks);
    expect(await shim.streamConsumers.text(chunks())).toBe(await nodeConsumers.text(chunks()));
    expect(await shim.streamConsumers.json(chunks())).toEqual(await nodeConsumers.json(chunks()));
    expect(String(await shim.streamConsumers.buffer(chunks()))).toBe(
      String(await nodeConsumers.buffer(chunks())),
    );
    expect(new Uint8Array(await shim.streamConsumers.arrayBuffer(chunks()))).toEqual(
      new Uint8Array(await nodeConsumers.arrayBuffer(chunks())),
    );
    expect(await (await shim.streamConsumers.blob(chunks())).text()).toBe(
      await (await nodeConsumers.blob(chunks())).text(),
    );
  });

  it("reads the shim's own streams", async () => {
    expect(await shim.streamConsumers.text(Readable.from(textChunks))).toBe('{"a":1}');
  });
});

describe("stream/web and util/types", () => {
  it("exposes the platform's web streams", () => {
    expect(shim.streamWeb.ReadableStream).toBe(globalThis.ReadableStream);
    expect(shim.streamWeb.CompressionStream).toBe(globalThis.CompressionStream);
    expect(shim.streamWeb.CountQueuingStrategy).toBe(globalThis.CountQueuingStrategy);
  });

  it("exposes the util type checks", () => {
    expect(shim.utilTypes.isDate(new Date())).toBe(true);
    expect(shim.utilTypes.isProxy({})).toBe(false);
  });
});
