import nodeBuffer from "node:buffer";
import { describe, expect, it } from "vitest";
import * as shim from "./buffer.ts";

describe("buffer", () => {
  it("checks UTF-8 and ASCII as Node does", () => {
    const samples = [
      new Uint8Array([104, 105]),
      new Uint8Array([0xc3, 0xa9]),
      new Uint8Array([0xc3]),
      new Uint8Array([0xff, 0xfe]),
      new Uint8Array(),
    ];
    for (const sample of samples) {
      expect(shim.isUtf8(sample)).toBe(nodeBuffer.isUtf8(sample));
      expect(shim.isAscii(sample)).toBe(nodeBuffer.isAscii(sample));
    }
    expect(shim.isUtf8(new Uint8Array([0x68]).buffer)).toBe(true);
  });

  it("reports the limits Node reports for strings", () => {
    expect(shim.constants.MAX_STRING_LENGTH).toBe(nodeBuffer.constants.MAX_STRING_LENGTH);
    expect(shim.constants.MAX_LENGTH).toBe(2 ** 32);
  });

  it("exports the polyfill's Buffer and its limits", () => {
    expect(shim.Buffer.from("hé").toString("hex")).toBe("68c3a9");
    expect(shim.kMaxLength).toBeTypeOf("number");
    expect(shim.INSPECT_MAX_BYTES).toBe(50);
    expect(shim.SlowBuffer(3).length).toBe(3);
    expect(shim.default.Buffer).toBe(shim.Buffer);
    expect(shim.atob_("aGk=")).toBe("hi");
    expect(shim.btoa_("hi")).toBe("aGk=");
  });
});

describe("base64url", () => {
  it("is an encoding, and encodes and decodes as Node does", () => {
    const bytes = Uint8Array.from({ length: 64 }, (_, index) => (index * 37 + 251) % 256);
    const node = nodeBuffer.Buffer.from(bytes).toString("base64url");

    expect(shim.Buffer.isEncoding("base64url")).toBe(true);
    expect(shim.Buffer.from(bytes).toString("base64url")).toBe(node);
    expect([...shim.Buffer.from(node, "base64url")]).toEqual([...bytes]);
    expect(shim.Buffer.byteLength(node, "base64url")).toBe(bytes.length);
  });
});
