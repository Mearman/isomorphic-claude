/**
 * Composable tool runner (`git`, `rg`, `qjs`/`quickjs`, `esbuild`) pairing any `providers-contract` storage provider (`provider-memory`, `provider-opfs`, `provider-fsa`, `provider-idb`) with direct Wasm/JS implementations.
 */
import { resolveFrom } from "providers-contract/paths.ts";
import type {
  AsyncCapability,
  AsyncProvider,
  RequestOf,
  ResponseOf,
  SyncCapability,
} from "providers-contract/provider.ts";
import { runGitCommand } from "./git-tools.ts";
import { runEsbuildOnVfs, runQuickJsOnVfs, type ToolRunResult } from "./js-esbuild-tools.ts";
import { runRipgrepWasm } from "./ripgrep-wasm.ts";
import { dirnamePosix } from "./vfs-adapter.ts";

const ENCODER = new TextEncoder();

/** Options configuring {@link createWasmTools} and {@link withWasmTools}. */
export interface WasmToolsOptions {
  readonly fs: AsyncCapability<"fs">;
  readonly syncFs?: SyncCapability<"fs">;
  readonly wasmURL?: string | URL;
  readonly wasmModule?: WebAssembly.Module;
}

/** High-level Wasm/JS tool interface operating against a single provider VFS. */
export interface WasmTools {
  readonly runProgram: (
    options: Readonly<{
      file: string;
      args: readonly string[];
      cwd: string;
      env?: Readonly<Record<string, string>>;
    }>,
  ) => Promise<ToolRunResult | undefined>;
  readonly git: (
    options: Readonly<{
      args: readonly string[];
      cwd: string;
      env?: Readonly<Record<string, string>>;
    }>,
  ) => Promise<ToolRunResult>;
  readonly rg: (
    options: Readonly<{
      args: readonly string[];
      cwd: string;
      env?: Readonly<Record<string, string>>;
    }>,
  ) => Promise<ToolRunResult>;
  readonly quickjs: typeof runQuickJsOnVfs;
  readonly esbuild: typeof runEsbuildOnVfs;
}

async function runEsbuildCli(
  options: Readonly<WasmToolsOptions & { args: readonly string[]; cwd: string }>,
): Promise<ToolRunResult> {
  const entries: string[] = [];
  let outfile: string | undefined;
  let outdir: string | undefined;
  let bundle = false;
  let format: "esm" | "cjs" | "iife" | undefined;
  let minify = false;

  for (const arg of options.args) {
    if (arg === "--bundle") bundle = true;
    else if (arg === "--minify") minify = true;
    else if (arg.startsWith("--outfile=")) outfile = arg.slice("--outfile=".length);
    else if (arg.startsWith("--outdir=")) outdir = arg.slice("--outdir=".length);
    else if (arg.startsWith("--format=")) {
      const value = arg.slice("--format=".length);
      if (value === "esm" || value === "cjs" || value === "iife") format = value;
    } else if (!arg.startsWith("-")) {
      entries.push(arg);
    }
  }
  if (entries.length === 0) {
    return {
      status: 1,
      stdout: new Uint8Array(0),
      stderr: ENCODER.encode("esbuild: missing entry point\n"),
    };
  }
  try {
    const built = await runEsbuildOnVfs({
      fs: options.fs,
      entryPoints: entries,
      cwd: options.cwd,
      bundle,
      minify,
      ...(outfile === undefined ? {} : { outfile }),
      ...(outdir === undefined ? {} : { outdir }),
      ...(format === undefined ? {} : { format }),
      ...(options.wasmURL === undefined ? {} : { wasmURL: options.wasmURL }),
      ...(options.wasmModule === undefined ? {} : { wasmModule: options.wasmModule }),
    });
    const stdoutText =
      outfile === undefined && outdir === undefined
        ? built.outputFiles.map((f) => f.text).join("\n")
        : "";

    return {
      status: 0,
      stdout: ENCODER.encode(stdoutText),
      stderr: new Uint8Array(0),
    };
  } catch (error) {
    return {
      status: 1,
      stdout: new Uint8Array(0),
      stderr: ENCODER.encode(`${error instanceof Error ? error.message : String(error)}\n`),
    };
  }
}

async function runQuickJsCli(
  options: Readonly<{
    fs: AsyncCapability<"fs">;
    syncFs?: SyncCapability<"fs">;
    args: readonly string[];
    cwd: string;
    env: Readonly<Record<string, string>>;
  }>,
): Promise<ToolRunResult> {
  let evalCode: string | undefined;
  let scriptFile: string | undefined;
  const scriptArgs: string[] = [];
  for (let i = 0; i < options.args.length; i += 1) {
    const arg = options.args[i];
    if ((arg === "-e" || arg === "--eval") && evalCode === undefined && scriptFile === undefined) {
      evalCode = options.args[++i];
    } else if (
      scriptFile === undefined &&
      evalCode === undefined &&
      arg !== undefined &&
      !arg.startsWith("-")
    ) {
      scriptFile = arg;
    } else if (arg !== undefined) {
      scriptArgs.push(arg);
    }
  }

  return runQuickJsOnVfs({
    fs: options.fs,
    ...(options.syncFs === undefined ? {} : { syncFs: options.syncFs }),
    ...(evalCode === undefined ? {} : { code: evalCode }),
    ...(scriptFile === undefined ? {} : { file: scriptFile }),
    cwd: options.cwd,
    env: options.env,
    args: scriptArgs,
  });
}

async function deliverOutput(
  sink: RequestOf<"exec", "run">["stdout"],
  data: Uint8Array<ArrayBuffer>,
  fs: Readonly<AsyncCapability<"fs">>,
): Promise<Uint8Array<ArrayBuffer>> {
  if (sink.kind === "capture") return data;
  if (sink.kind === "file") {
    await fs.mkdir({ path: dirnamePosix(sink.path), recursive: true });
    await fs.writeFile({
      path: sink.path,
      data,
      flag: sink.append ? "a" : "w",
    });
  }

  return new Uint8Array(0);
}

/** Creates a composable {@link WasmTools} suite wired to `options.fs` (and optional `syncFs` zero-copy shortcut). */
export function createWasmTools(options: Readonly<WasmToolsOptions>): WasmTools {
  const { fs, syncFs } = options;

  const gitTool = async (
    req: Readonly<{ args: readonly string[]; cwd: string; env?: Readonly<Record<string, string>> }>,
  ): Promise<ToolRunResult> =>
    runGitCommand({
      fs,
      cwd: req.cwd,
      args: req.args,
      ...(req.env === undefined ? {} : { env: req.env }),
    });

  const rgTool = async (
    req: Readonly<{ args: readonly string[]; cwd: string; env?: Readonly<Record<string, string>> }>,
  ): Promise<ToolRunResult> =>
    runRipgrepWasm({
      fs,
      ...(syncFs === undefined ? {} : { syncFs }),
      args: req.args,
      cwd: req.cwd,
      ...(req.env === undefined ? {} : { env: req.env }),
    });

  const runProgram = async (
    req: Readonly<{
      file: string;
      args: readonly string[];
      cwd: string;
      env?: Readonly<Record<string, string>>;
    }>,
  ): Promise<ToolRunResult | undefined> => {
    const name = req.file.includes("/") ? req.file.slice(req.file.lastIndexOf("/") + 1) : req.file;
    if (name === "git") return gitTool(req);
    if (name === "rg") return rgTool(req);
    if (name === "qjs" || name === "quickjs") {
      return runQuickJsCli({
        fs,
        ...(syncFs === undefined ? {} : { syncFs }),
        args: req.args,
        cwd: req.cwd,
        env: req.env ?? {},
      });
    }
    if (name === "esbuild") {
      return runEsbuildCli({ ...options, args: req.args, cwd: req.cwd });
    }

    return undefined;
  };

  return {
    runProgram,
    git: gitTool,
    rg: rgTool,
    quickjs: runQuickJsOnVfs,
    esbuild: runEsbuildOnVfs,
  };
}

/**
 * Wraps an `AsyncProvider`, intercepting `exec.run` calls for `git`, `rg` (Wasm ripgrep), `qjs`/`quickjs`, and `esbuild`, while delegating other commands to the underlying provider's `exec` capability.
 */
export function withWasmTools(
  provider: Readonly<AsyncProvider>,
  options: Readonly<Omit<WasmToolsOptions, "fs">> = {},
): AsyncProvider & { readonly wasmTools: WasmTools } {
  const wasmTools = createWasmTools({ fs: provider.fs, ...options });

  return {
    fs: provider.fs,
    process: provider.process,
    net: provider.net,
    wasmTools,
    exec: {
      ...provider.exec,
      run: async (request: RequestOf<"exec", "run">): Promise<ResponseOf<"exec", "run">> => {
        if (request.command.kind === "program") {
          const outcome = await wasmTools.runProgram({
            file: request.command.file,
            args: request.command.args,
            cwd: resolveFrom("/", request.cwd),
            env: request.env,
          });
          if (outcome !== undefined) {
            return {
              status: outcome.status,
              signal: null,
              stdout: await deliverOutput(request.stdout, outcome.stdout, provider.fs),
              stderr: await deliverOutput(request.stderr, outcome.stderr, provider.fs),
            };
          }
        }

        return provider.exec.run(request);
      },
    },
  };
}
