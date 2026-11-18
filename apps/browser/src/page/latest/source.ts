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
}

/** How far the loader has got. */
export interface Loading {
  /** The stage it is in. */
  readonly stage: LatestStage;
  /** The compressed bytes of the download read so far. */
  readonly read: number;
  /** The download's size, when the registry says it. */
  readonly total: number | undefined;
}

/** What the loader is doing before it has reported anything. */
export const LOADING_START: Loading = { stage: "packument", read: 0, total: undefined };

const BYTES_PER_MEGABYTE = 1_000_000;
const MEGABYTE_DIGITS = 1;

/** A byte count in megabytes, to one decimal place. */
function megabytes(bytes: number): string {
  return (bytes / BYTES_PER_MEGABYTE).toFixed(MEGABYTE_DIGITS);
}

/**
 * The status line while the loader works.
 * @param loading - How far it has got.
 * @returns For the download, the bytes read and the total when known; otherwise the stage's name.
 */
export function describeLoading(loading: Loading): string {
  if (loading.stage !== "download" || loading.read === 0) return `loading: ${loading.stage}`;
  const total = loading.total === undefined ? "" : ` of ${megabytes(loading.total)}`;

  return `loading: download ${megabytes(loading.read)}${total} MB`;
}

/**
 * The next state of the loader's progress after it reports.
 * @param loading - How far it had got.
 * @param progress - What it reported.
 * @returns The new progress; a report that says nothing new returns `loading` itself.
 */
export function applyProgress(loading: Loading, progress: LoadProgress): Loading {
  switch (progress.kind) {
    case "stage":
      return progress.phase === "start"
        ? { stage: progress.stage, read: loading.read, total: loading.total }
        : loading;
    case "download":
      return { stage: "download", read: progress.read, total: progress.total };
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
    chosen: { bundle: result.bundle, assets: result.assets },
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
