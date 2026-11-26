import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { bunRequestInit } from "./bun-fetch.ts";

describe("bunRequestInit", () => {
  it("gzips the body and says so in content-encoding when compress is gzip, keeping the other headers", async () => {
    const init = await bunRequestInit({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"a":1}',
      compress: "gzip",
    });
    const headers = new Headers(init?.headers);
    const body = init?.body;

    expect(init).not.toHaveProperty("compress");
    expect(init?.method).toBe("POST");
    expect(headers.get("content-encoding")).toBe("gzip");
    expect(headers.get("content-type")).toBe("application/json");
    expect(body).toBeInstanceOf(ArrayBuffer);
    expect(body instanceof ArrayBuffer ? gunzipSync(new Uint8Array(body)).toString() : "").toBe(
      '{"a":1}',
    );
  });

  it("gzips a byte body as well as a string", async () => {
    const body = (
      await bunRequestInit({ body: new TextEncoder().encode("bytes"), compress: "gzip" })
    )?.body;

    expect(body instanceof ArrayBuffer ? gunzipSync(new Uint8Array(body)).toString() : "").toBe(
      "bytes",
    );
  });

  it("leaves options without compress as they are", async () => {
    const init = { method: "GET", headers: { a: "b" } };

    expect(await bunRequestInit(init)).toBe(init);
    expect(await bunRequestInit(undefined)).toBeUndefined();
  });

  it("refuses an encoding it cannot compress in", async () => {
    await expect(bunRequestInit({ body: "x", compress: "br" })).rejects.toThrow(
      "cannot compress a request body as br",
    );
  });
});
