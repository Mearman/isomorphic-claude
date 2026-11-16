/**
 * What the page shows about latest mode: which bundle a message runs on, and how far the loading of the newest Claude Code has got. Pure, so the state's transitions and the wording are tested without a browser.
 */
import type { LatestStage } from "isomorphic-claude-code/latest/errors.ts";
import type { LoadProgress, LoadResult } from "isomorphic-claude-code/latest/orchestrator.ts";

/** The bundle the page runs messages on. */
export type Source =
  | { readonly kind: "build"; readonly version: string }
  | { readonly kind: "latest"; readonly version: string; readonly fromCache: boolean }
  | {
      readonly kind: "fallback";
      readonly version: string;
      readonly stage: LatestStage;
      readonly message: string;
    };

/** The latest bundle the page hands to the frames, which run it instead of the build-time one. */
export interface ChosenBundle {
  readonly bundle: string;
  readonly assets: Readonly<Record<string, string>>;
}

/** How far the loader has got. */
export interface Loading {
  /** The stage it is in, or `fallback` once a stage has failed and the build-time bundle is being read. */
  readonly stage: LatestStage | "fallback";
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
  if (loading.stage === "fallback") return "latest failed: reading the build-time bundle";
  if (loading.stage !== "download" || loading.read === 0) return `latest: ${loading.stage}`;
  const total = loading.total === undefined ? "" : ` of ${megabytes(loading.total)}`;

  return `latest: download ${megabytes(loading.read)}${total} MB`;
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
    case "fallback":
      return { stage: "fallback", read: loading.read, total: loading.total };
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
 * @returns The source to show, and the bundle to hand to the frames when it is the latest one (the build-time bundle is run from its own URL).
 */
export function sourceOf(result: LoadResult): {
  readonly source: Source;
  readonly chosen: ChosenBundle | null;
} {
  if (result.source === "latest") {
    return {
      source: { kind: "latest", version: result.version, fromCache: result.fromCache },
      chosen: { bundle: result.bundle, assets: result.assets },
    };
  }

  return {
    source:
      result.reason === undefined
        ? { kind: "build", version: result.version }
        : {
            kind: "fallback",
            version: result.version,
            stage: result.reason.stage,
            message: result.reason.message,
          },
    chosen: null,
  };
}

/** The first line of a message: a failure's message may carry the stack of the frame it came from, which does not belong in one line of the chrome. */
function firstLine(message: string): string {
  return message.split("\n", 1)[0] ?? message;
}

/**
 * The persistent line of the page chrome.
 * @param source - The bundle messages run on.
 * @returns Exactly one of `running build-time <version>`, `running latest <version>` (with ` (from cache)` when the cache had it) or `fell back to build-time <version>: <stage>: <message>`.
 */
export function describeSource(source: Source): string {
  switch (source.kind) {
    case "build":
      return `running build-time ${source.version}`;
    case "latest":
      return `running latest ${source.version}${source.fromCache ? " (from cache)" : ""}`;
    case "fallback":
      return `fell back to build-time ${source.version}: ${source.stage}: ${firstLine(source.message)}`;
    default:
      return source satisfies never;
  }
}
