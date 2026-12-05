import { afterEach, describe, expect, it, vi } from "vitest";
import { spawn } from "../child_process.ts";
import { BROWSER_OPENER } from "./start.ts";

describe("BROWSER_OPENER in child_process/start", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("intercepts spawning BROWSER_OPENER, invokes globalThis.__OPEN_URL, and exits cleanly", async () => {
    const opened: string[] = [];
    vi.stubGlobal("__OPEN_URL", (url: string) => {
      opened.push(url);
    });

    const child = spawn(BROWSER_OPENER, ["https://claude.ai/oauth/authorize?state=abc"]);
    const code = await new Promise<number | null>((resolve) => {
      child.on("close", (exitCode) => {
        resolve(exitCode);
      });
    });

    expect(opened).toEqual(["https://claude.ai/oauth/authorize?state=abc"]);
    expect(code).toBe(0);
  });
});
