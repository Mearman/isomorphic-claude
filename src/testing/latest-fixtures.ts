import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { vi } from "vitest";
import type { BrowserBuildOptions } from "../latest/browser-build.ts";
import type { SmokeRun } from "../latest/smoke.ts";

const REPOSITORY = path.resolve(import.meta.dirname, "..", "..");

/** A temporary directory with what `bundleBrowser` needs to bundle a synthetic program. */
export interface BuildFixture {
  /** The layout to pass to `buildInBrowser`. */
  readonly layout: BrowserBuildOptions["layout"];
  /** Boots a bundle's text in this process, as the page's frame would, and resolves with what `--version` printed. */
  readonly run: (bundle: string) => SmokeRun;
  /** Removes the directory. */
  readonly cleanup: () => void;
}

/** Points `process.argv` at the arguments and collects what is written to standard output, until `restore` is called. */
function captureProcess(args: readonly string[]): { written: string[]; restore: () => void } {
  const written: string[] = [];
  const originalArgv = process.argv;
  const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    written.push(String(chunk));

    return true;
  });
  Reflect.set(process, "argv", [...originalArgv.slice(0, 2), ...args]);

  return {
    written,
    restore: () => {
      write.mockRestore();
      Reflect.set(process, "argv", originalArgv);
    },
  };
}

/**
 * Creates the directory a synthetic build needs: an empty shim directory and an entry that imports the program.
 * @returns The layout, a runner for built bundles and a cleanup.
 */
export function createBuildFixture(): BuildFixture {
  const work = mkdtempSync(path.join(tmpdir(), "latest-fixture-"));
  const shimDir = path.join(work, "shims");
  mkdirSync(shimDir);
  const entryPoint = path.join(work, "entry.ts");
  writeFileSync(entryPoint, 'import "/$bunfs/root/cli";\n');
  let runs = 0;

  return {
    layout: { shimDir, entryPoint, packageDir: REPOSITORY },
    run: (bundle) => async (args) => {
      runs += 1;
      const file = path.join(work, `bundle-${String(runs)}.mjs`);
      writeFileSync(file, bundle);
      const capture = captureProcess(args);
      try {
        await import(pathToFileURL(file).href);
      } finally {
        capture.restore();
      }

      return { exit: 0, stdout: capture.written.join("") };
    },
    cleanup: () => {
      rmSync(work, { recursive: true, force: true });
    },
  };
}

/**
 * A readable stream over bytes, delivered in chunks of a given size.
 * @param bytes - The content.
 * @param chunkSize - The size of each chunk.
 * @returns The stream.
 */
export function streamOf(bytes: Uint8Array, chunkSize: number): ReadableStream<Uint8Array> {
  let at = 0;

  return new ReadableStream({
    pull(controller) {
      if (at >= bytes.length) {
        controller.close();

        return;
      }
      controller.enqueue(bytes.subarray(at, at + chunkSize));
      at += chunkSize;
    },
  });
}
