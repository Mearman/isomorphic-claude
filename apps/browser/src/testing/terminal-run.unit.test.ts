import { describe, expect, it } from "vitest";
import { stillScreen } from "../../e2e/terminal-run.ts";

/** A reader that returns each of `screens` in turn and then the last again, and counts its reads. */
function reader(screens: readonly string[]): { read: () => Promise<string>; reads: () => number } {
  let count = 0;

  return {
    read: async () => {
      const screen = screens[Math.min(count, screens.length - 1)] ?? "";
      count += 1;

      return Promise.resolve(screen);
    },
    reads: () => count,
  };
}

describe("reading a screen once it holds still", () => {
  it("returns the screen at once when the next read agrees", async () => {
    const source = reader(["prompt", "prompt"]);

    expect(await stillScreen(source.read, "prompt")).toBe("prompt");
    expect(source.reads()).toBe(1);
  });

  it("waits out a screen still being drawn and returns the one it settles on", async () => {
    const source = reader(["logo", "logo and notice", "logo and notice"]);

    expect(await stillScreen(source.read, "header")).toBe("logo and notice");
    expect(source.reads()).toBe(3);
  });

  it("gives up on a screen that never holds still and returns the last read", async () => {
    let count = 0;
    const read = async (): Promise<string> => {
      count += 1;

      return Promise.resolve(`frame ${String(count)}`);
    };

    expect(await stillScreen(read, "frame 0")).toBe("frame 21");
  });
});
