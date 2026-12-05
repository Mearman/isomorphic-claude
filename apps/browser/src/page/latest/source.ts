/**
 * What the page shows about latest mode: which bundle a message runs on, and how far the loading of the newest Claude Code has got. Pure, so the state's transitions and the wording are tested without a browser.
 */
import type { LatestStage } from "claude-runtime/latest/errors.ts";
import type { LoadProgress, LoadResult } from "claude-runtime/latest/orchestrator.ts";

/** The Claude Code the page runs messages on: the version it loaded and whether the cache had it. */
export interface Source {
  readonly version: string;
  readonly fromCache: boolean;
}

/** Why the chosen version could not be loaded: the stage that failed and its message. */
export interface LoadFailed {
  readonly stage: LatestStage;
  readonly message: string;
}

/** The bundle the page hands to the frames. */
export interface ChosenBundle {
  readonly bundle: string;
  readonly assets: Readonly<Record<string, string>>;
  readonly binaryAssets?: Readonly<Record<string, string>>;
}

/** How far the loader has got. */
export interface Loading {
  /** The stage it is in. */
  readonly stage: LatestStage;
  /** The compressed bytes of the download read so far. */
  readonly read: number;
  /** The download's size, when the registry says it. */
  readonly total: number | undefined;
  /** A sub-step description inside `stage`, cleared when another stage starts. */
  readonly detail?: string;
  /** Set when the unpatched executable came from the OPFS download cache rather than downloading over HTTP. */
  readonly downloadFromCache?: boolean;
}

/** What the loader is doing before it has reported anything. */
export const LOADING_START: Loading = { stage: "packument", read: 0, total: undefined };

const BYTES_PER_MEGABYTE = 1_000_000;
const MEGABYTE_DIGITS = 1;
const MIN_ELAPSED_SECONDS = 2;

/** A byte count in megabytes, to one decimal place. */
function megabytes(bytes: number): string {
  return (bytes / BYTES_PER_MEGABYTE).toFixed(MEGABYTE_DIGITS);
}

/**
 * The status line while the loader works.
 * @param loading - How far it has got.
 * @param elapsedSeconds - Seconds spent in the current stage, shown once at least two have passed.
 * @returns For the download once bytes arrive, the megabytes read and total; otherwise the stage name with any detail and elapsed time.
 */
export function describeLoading(loading: Loading, elapsedSeconds?: number): string {
  if (loading.stage === "download" && loading.read > 0) {
    const total = loading.total === undefined ? "" : ` of ${megabytes(loading.total)}`;

    return `loading: download ${megabytes(loading.read)}${total} MB`;
  }
  const elapsed =
    elapsedSeconds !== undefined && elapsedSeconds >= MIN_ELAPSED_SECONDS
      ? `${String(elapsedSeconds)}s`
      : undefined;
  const parts = [loading.detail, elapsed].filter((part): part is string => part !== undefined);

  return parts.length === 0
    ? `loading: ${loading.stage}`
    : `loading: ${loading.stage} (${parts.join(", ")})`;
}

/**
 * The next state of the loader's progress after it reports.
 * @param loading - How far it had got.
 * @param progress - What it reported.
 * @returns The new progress; a report that says nothing new returns `loading` itself.
 */
export function applyProgress(loading: Loading, progress: LoadProgress): Loading {
  const cachedDownloadFlag = loading.downloadFromCache === true ? { downloadFromCache: true } : {};

  switch (progress.kind) {
    case "stage":
      return progress.phase === "start"
        ? {
            stage: progress.stage,
            read: loading.read,
            total: loading.total,
            ...cachedDownloadFlag,
          }
        : loading;
    case "download":
      return { stage: "download", read: progress.read, total: progress.total };
    case "detail":
      return loading.stage === progress.stage && loading.detail === progress.detail
        ? loading
        : {
            stage: progress.stage,
            read: loading.read,
            total: loading.total,
            detail: progress.detail,
            ...cachedDownloadFlag,
          };
    case "download-cache":
      return progress.hit
        ? {
            stage: "download",
            read: loading.read,
            total: loading.total,
            detail: "loaded from browser cache",
            downloadFromCache: true,
          }
        : loading;
    case "cache":
    case "failed":
      return loading;
    default:
      return progress satisfies never;
  }
}

/**
 * What a finished load means for the page.
 * @param result - What `loadClaudeCode` returned.
 * @returns The source to show, and the bundle to hand to the frames.
 */
export function sourceOf(result: LoadResult): {
  readonly source: Source;
  readonly chosen: ChosenBundle;
} {
  return {
    source: { version: result.version, fromCache: result.fromCache },
    chosen: {
      bundle: result.bundle,
      assets: result.assets,
      ...(result.binaryAssets === undefined ? {} : { binaryAssets: result.binaryAssets }),
    },
  };
}

/** The first line of a message: a failure's message may carry the stack of the frame it came from, which does not belong in one line of the chrome. */
function firstLine(message: string): string {
  return message.split("\n", 1)[0] ?? message;
}

/**
 * The persistent line of the page chrome.
 * @param source - The Claude Code messages run on.
 * @returns `running Claude Code <version>`, with ` (from cache)` when the cache had it.
 */
export function describeSource(source: Source): string {
  return `running Claude Code ${source.version}${source.fromCache ? " (from cache)" : ""}`;
}

/**
 * The line shown when the chosen version could not be loaded.
 * @param failed - The stage that failed and its message.
 * @returns `could not load Claude Code: <stage>: <first line of the message>`; pick another version to try again.
 */
export function describeFailure(failed: LoadFailed): string {
  return `could not load Claude Code: ${failed.stage}: ${firstLine(failed.message)}`;
}
