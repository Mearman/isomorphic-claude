import { describe, expect, it, vi } from "vitest";
import { finished } from "../../e2e/driver.ts";
import type { DriverPage } from "../../e2e/driver.ts";

/** A minimal Playwright `Page` stand-in driven from fixed `#status`, `#output`, `#files` and `#source` values. */
function fakePage(
  fields: Readonly<{
    status: string;
    output?: string;
    files?: string;
    source?: string;
    hasSource?: boolean;
  }>,
): DriverPage {
  const byId = new Map<string, string>([
    ["#status", fields.status],
    ["#output", fields.output ?? ""],
    ["#files", fields.files ?? ""],
    ["#source", fields.source ?? ""],
  ]);
  const waitForFunction = vi.fn(async (predicate: () => boolean) => {
    const previousDocument: unknown = Reflect.get(globalThis, "document");
    Reflect.set(globalThis, "document", {
      querySelector: (selector: string) => ({ textContent: byId.get(selector) ?? "" }),
    });
    try {
      if (!predicate()) {
        const timeoutError = new Error("Timed out");
        timeoutError.name = "TimeoutError";
        throw timeoutError;
      }
    } finally {
      if (previousDocument === undefined) {
        Reflect.deleteProperty(globalThis, "document");
      } else {
        Reflect.set(globalThis, "document", previousDocument);
      }
    }

    return Promise.resolve(undefined);
  });
  const textContent = vi.fn(async (selector: string) =>
    Promise.resolve(byId.get(selector) ?? null),
  );
  const locator = vi.fn((selector: string) => ({
    count: async () =>
      Promise.resolve(selector === "#source" && fields.hasSource === false ? 0 : 1),
  }));

  return { waitForFunction, textContent, locator };
}

describe("driver finished helper", () => {
  it("fails at once when the page reports no exit without waiting for the run timeout", async () => {
    const page = fakePage({
      status:
        "no exit (runner: the process thread failed: Uncaught ProviderError: EIO: i/o error, bridge fs.stat)",
      source: "2.1.336 (from cache)",
      output: "say hi again",
    });

    await expect(finished(page)).rejects.toThrow(
      'the run ended without an exit; the page showed status "no exit (runner: the process thread failed: Uncaught ProviderError: EIO: i/o error, bridge fs.stat)", source "2.1.336 (from cache)", output "say hi again"',
    );
  });

  it("returns the status, output, files and source once a process exits", async () => {
    const page = fakePage({
      status: "exit 0",
      output: "hello",
      files: "/work/a.txt",
      source: "2.1.336 (from cache)",
    });

    await expect(finished(page)).resolves.toEqual({
      status: "exit 0",
      output: "hello",
      files: "/work/a.txt",
      source: "2.1.336 (from cache)",
    });
  });

  it("includes page diagnostics when waiting for an exit times out", async () => {
    const page = fakePage({
      status: "running",
      output: "still waiting",
      source: "2.1.336",
    });

    await expect(finished(page)).rejects.toThrow(
      'timed out waiting for the run to exit; the page showed status "running", source "2.1.336", output "still waiting"',
    );
  });
});
