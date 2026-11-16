import { describe, expect, it } from "vitest";
import { consoleLine, describeError, exitOf, keptFiles, keptText } from "./dump.ts";

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

describe("exitOf", () => {
  it("reads the code from a thrown value, an event's error or a rejection's reason", () => {
    expect(exitOf({ __exit: 3 })).toBe(3);
    expect(exitOf({ reason: { __exit: 0 } })).toBe(0);
  });

  it("is undefined for an ordinary error", () => {
    expect(exitOf(new Error("boom"))).toBeUndefined();
    expect(exitOf(undefined)).toBeUndefined();
  });
});

describe("keptFiles", () => {
  it("keeps the working files and the CLI's session records, decoded as text", () => {
    expect(
      keptFiles({
        "/work/a.txt": encode("héllo"),
        "/home/user/.claude/projects/p/s.jsonl": encode("{}"),
        "/usr/bin/cat": encode("#!shim"),
        "/home/user/.claude/settings.json": encode("{}"),
      }),
    ).toEqual({ "/work/a.txt": "héllo", "/home/user/.claude/projects/p/s.jsonl": "{}" });
  });
});

describe("consoleLine", () => {
  it("joins strings as they are and other values as JSON", () => {
    expect(consoleLine(["a", { b: 1 }, 2])).toBe('a {"b":1} 2');
  });
});

describe("describeError", () => {
  it("uses the stack when there is one and cuts to the limit", () => {
    expect(describeError({ stack: "Error: x\n at y" }, 8)).toBe("Error: x");
    expect(describeError("plain", 100)).toBe("plain");
  });
});

describe("keptText", () => {
  it("keeps the same paths as keptFiles", () => {
    expect(keptText({ "/work/a": "1", "/usr/bin/cat": "#!shim" })).toEqual({ "/work/a": "1" });
  });
});
