import { describe, expect, it } from "vitest";
import { createTerminalLink } from "./terminal-link.ts";

const bytes = (text: string) => new Uint8Array(new TextEncoder().encode(text));

describe("createTerminalLink", () => {
  it("shows a terminal that starts late, or again, all the output so far", () => {
    const link = createTerminalLink();
    link.output.send(bytes("a"));
    const seen: Uint8Array[] = [];
    const stop = link.output.listen((value) => {
      seen.push(value);
    });
    link.output.send(bytes("b"));
    stop();
    link.output.send(bytes("c"));
    const again: Uint8Array[] = [];
    link.output.listen((value) => {
      again.push(value);
    });

    expect(seen).toEqual([bytes("a"), bytes("b")]);
    expect(again).toEqual([bytes("a"), bytes("b"), bytes("c")]);
  });

  it("delivers each key once, holding those typed before the process listened", () => {
    const link = createTerminalLink();
    link.input.send({ type: "input", data: bytes("a") });
    const first: unknown[] = [];
    const stop = link.input.listen((value) => {
      first.push(value);
    });
    stop();
    link.input.send({ type: "input", data: bytes("b") });
    const second: unknown[] = [];
    link.input.listen((value) => {
      second.push(value);
    });

    expect(first).toEqual([{ type: "input", data: bytes("a") }]);
    expect(second).toEqual([{ type: "input", data: bytes("b") }]);
  });
});
