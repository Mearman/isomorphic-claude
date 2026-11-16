/**
 * The smoke test a freshly built bundle must pass before it is used: the page boots it with `--version` (and then a scripted tool turn) in a throwaway frame, and this decides from what came back. The booting is the page's `run`; the decision is pure.
 */
import { messageOf } from "./errors.ts";

/** What booting the bundle once produced. */
export interface SmokeRunResult {
  /** The process's exit code. */
  readonly exit: number;
  /** What it wrote to standard output. */
  readonly stdout: string;
}

/** What the page supplies: boots the bundle with the arguments and resolves when it exits, or when it has printed a version, since a browser has no empty event loop to end a process that returns without calling `process.exit`. */
export type SmokeRun = (
  args: readonly string[],
  context: { readonly signal: AbortSignal },
) => Promise<SmokeRunResult>;

/** Options of `smokeTest`. */
export interface SmokeOptions {
  /** Boots the bundle in a throwaway frame. */
  readonly run: SmokeRun;
  /** The version the bundle should report, when it is known; a different one fails the test. */
  readonly expectedVersion?: string;
  /** How long `--version` may take, in milliseconds; defaults to `SMOKE_TIMEOUT_MS`. */
  readonly timeoutMs?: number;
}

/** The bundle failed its smoke test; the subclasses name how. */
export class SmokeFailedError extends Error {
  override name = "SmokeFailedError";
}

/** The bundle did not exit within the time limit. */
export class SmokeTimeoutError extends SmokeFailedError {
  override name = "SmokeTimeoutError";
}

/** The bundle exited with a non-zero code. */
export class SmokeExitError extends SmokeFailedError {
  override name = "SmokeExitError";
}

/** The bundle exited 0 but printed no version, or a different one. */
export class SmokeOutputError extends SmokeFailedError {
  override name = "SmokeOutputError";
}

/** The page's `run` itself threw (the frame could not boot the bundle). */
export class SmokeBootError extends SmokeFailedError {
  override name = "SmokeBootError";
}

/** How long `--version` may take before the bundle counts as hung. */
export const SMOKE_TIMEOUT_MS = 20_000;

const VERSION = /\b(\d+\.\d+\.\d+(?:-[\w.]+)?)\b/;

/**
 * The version a process printed on standard output.
 * @param stdout - What the process wrote.
 * @returns The first version number in it, or `undefined` when it printed none.
 */
export function printedVersion(stdout: string): string | undefined {
  return VERSION.exec(stdout)?.[1];
}

/**
 * Boots the bundle with `--version` and checks that it printed a version and exited 0 in time.
 * @param options - The page's `run`, an optional expected version and the time limit.
 * @returns The version the bundle printed.
 * @throws `SmokeTimeoutError`, `SmokeExitError`, `SmokeOutputError` or `SmokeBootError`, each a `SmokeFailedError`.
 */
export async function smokeTest(options: SmokeOptions): Promise<string> {
  const limit = options.timeoutMs ?? SMOKE_TIMEOUT_MS;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new SmokeTimeoutError(`--version did not exit within ${String(limit)} ms`));
    }, limit);
  });
  let result: SmokeRunResult;
  try {
    result = await Promise.race([
      options.run(["--version"], { signal: controller.signal }).catch((error: unknown) => {
        if (error instanceof SmokeFailedError) {
          throw error;
        }
        throw new SmokeBootError(`the bundle could not boot: ${messageOf(error)}`, {
          cause: error,
        });
      }),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
  if (result.exit !== 0) {
    throw new SmokeExitError(`--version exited ${String(result.exit)}`);
  }
  const version = printedVersion(result.stdout);
  if (version === undefined) {
    throw new SmokeOutputError("--version printed no version");
  }
  if (options.expectedVersion !== undefined && version !== options.expectedVersion) {
    throw new SmokeOutputError(`--version printed ${version}, expected ${options.expectedVersion}`);
  }

  return version;
}
