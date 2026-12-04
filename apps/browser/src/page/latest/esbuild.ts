import wasmUrl from "esbuild-wasm/esbuild.wasm?url";
import type { EsbuildBuild } from "claude-runtime/build/bundle.ts";
import { shimPackSchema } from "claude-runtime/build/pack-types.ts";
import { withShimPack } from "claude-runtime/latest/pack.ts";

let ready: Promise<EsbuildBuild> | undefined;
let compiledWasm: Promise<WebAssembly.Module> | undefined;

const BYTES_PER_MEGABYTE = 1_000_000;
const MEGABYTE_DIGITS = 1;
const PROGRESS_INTERVAL_MS = 150;
const DECIMAL_RADIX = 10;

/** Formats a byte count in megabytes to one decimal place. */
function megabytes(bytes: number): string {
  return (bytes / BYTES_PER_MEGABYTE).toFixed(MEGABYTE_DIGITS);
}

/** Downloads `wasmUrl` with progress reporting and compiles it into a `WebAssembly.Module`. */
async function compileWasm(onDetail?: (detail: string) => void): Promise<WebAssembly.Module> {
  const response = await fetch(wasmUrl);
  if (!response.ok) {
    throw new Error(`esbuild.wasm answered ${String(response.status)}`);
  }
  const length = Number.parseInt(response.headers.get("content-length") ?? "", DECIMAL_RADIX);
  const total = Number.isInteger(length) && length > 0 ? length : undefined;
  let bytes: Uint8Array<ArrayBuffer>;
  if (response.body === null) {
    bytes = new Uint8Array(await response.arrayBuffer());
  } else {
    const chunks: Uint8Array[] = [];
    let read = 0;
    let lastReportAt = 0;
    await response.body.pipeTo(
      new WritableStream<Uint8Array>({
        write(chunk) {
          chunks.push(chunk);
          read += chunk.byteLength;
          const now = Date.now();
          if (
            lastReportAt === 0 ||
            now - lastReportAt >= PROGRESS_INTERVAL_MS ||
            (total !== undefined && read >= total)
          ) {
            lastReportAt = now;
            const totalText = total === undefined ? "" : ` of ${megabytes(total)}`;
            onDetail?.(`downloading esbuild-wasm ${megabytes(read)}${totalText} MB`);
          }
        },
      }),
    );
    bytes = new Uint8Array(read);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
  }
  onDetail?.("compiling esbuild-wasm");

  return WebAssembly.compile(bytes);
}

/** Returns the cached compiled `WebAssembly.Module`, downloading and compiling it once. */
async function wasmModuleFor(onDetail?: (detail: string) => void): Promise<WebAssembly.Module> {
  compiledWasm ??= compileWasm(onDetail).catch((error: unknown) => {
    compiledWasm = undefined;
    throw error;
  });

  return compiledWasm;
}

/** The key of the shims and bundler this page was built with: a bundle cached under another key was built by different code. */
export async function pageShimKey(): Promise<string> {
  return (await import("virtual:shim-pack")).shimKey;
}

/** Starts esbuild-wasm from the page's own origin and reads the pack of shims, once. */
async function start(onDetail?: (detail: string) => void): Promise<EsbuildBuild> {
  onDetail?.("loading bundler & shim pack");
  const [esbuild, pack] = await Promise.all([
    import("esbuild-wasm/esm/browser.js"),
    import("virtual:shim-pack").then((module) => shimPackSchema.parse(module.default)),
  ]);
  try {
    const wasmModule = await wasmModuleFor(onDetail);
    onDetail?.("initialising esbuild-wasm");
    await esbuild.initialize({ wasmModule });
  } catch {
    onDetail?.("initialising esbuild-wasm");
    await esbuild.initialize({ wasmURL: wasmUrl });
  }
  const build = withShimPack(esbuild.build, pack);

  // esbuild-wasm keeps the heap of the largest build it ran for as long as its worker lives, which for the whole Claude Code bundle is gigabytes of the renderer: stopping the worker once a build is done gives that memory back, and the next build starts it again.
  return async (options) => {
    try {
      return await build(options);
    } finally {
      ready = undefined;
      await esbuild.stop();
    }
  };
}

/**
 * The page's in-browser bundler: esbuild-wasm, started on first use with its wasm file served from the page's own origin, reading the shims and their packages from the pack the page was built with.
 * @param onDetail - Optional callback receiving startup sub-step descriptions.
 * @returns esbuild's `build`, over the pack. A failure to start is not remembered, so a later call tries again.
 */
export async function pageEsbuild(onDetail?: (detail: string) => void): Promise<EsbuildBuild> {
  ready ??= start(onDetail).catch((error: unknown) => {
    ready = undefined;
    throw error;
  });

  return ready;
}
