import { useCallback, useEffect, useState, type ReactElement } from "react";
import type { Files, FrameMessage, TerminalInput } from "claude-runtime/host/protocol.ts";
import type { SessionStorageKind } from "claude-runtime/host/machine.ts";
import { STARTING_FILES, type CodeChoice } from "claude-runtime/host/scenario.ts";
import { inspectOpfsCaches, type OpfsCacheSummary } from "claude-runtime/latest/cache.ts";
import type { ListedRelease } from "claude-runtime/latest/registry.ts";
import type { AppVersionInfo } from "./app-version.ts";
import type { UpdateChecker } from "./auto-update.ts";
import type { CodeLoader, ReleaseLister } from "./latest/loader.ts";
import type { PageSession } from "./persistence.ts";
import { RunnerFrame } from "./RunnerFrame.tsx";
import type { Run } from "./state.ts";
import type { Channel } from "./terminal-link.ts";

/** The properties of the {@link App}. */
export interface AppProps {
  /** Loads the Claude Code version the person chose; the first message waits for it. */
  readonly loadCode: CodeLoader;
  /** Lists the releases the registry publishes for the chosen platform, for the version control. */
  readonly listReleases: ReleaseLister;
  /** The version choice the page opens on, such as the one its address names; the default choice without it. */
  readonly initialCode?: CodeChoice;
  /** The stored session the page opens, saves into after each run and re-reads when another tab writes it; without it nothing outlives the tab. */
  readonly session?: PageSession;
  /** Storage backend the initial session opened with (`"idb"` default, `"opfs"`, or `"fsa"`). */
  readonly initialStorage?: SessionStorageKind;
  /** Opens the stored session called `name`, for a session this tab starts beside the first; without it the tab holds one session. */
  readonly openSession?: (name: string, storage?: SessionStorageKind) => Promise<PageSession>;
  /** Whether the browser offers `window.showDirectoryPicker` (`false` in Firefox and Safari). */
  readonly hasLocalDirectory?: boolean;
  /** Prompts the person to pick a local directory for `sessionName` and mounts it at `/work`. */
  readonly onPickDirectory?: (
    sessionName: string,
  ) => Promise<Readonly<{ name: string; session: PageSession }> | undefined>;
  /** Restores a persisted directory handle for `sessionName`, requesting permission when `request` is true. */
  readonly onRestoreDirectory?: (
    sessionName: string,
    request?: boolean,
  ) => Promise<
    | Readonly<{
        name: string;
        permission: "granted" | "prompt" | "denied";
        session?: PageSession;
      }>
    | undefined
  >;
  /** Whether the page's origin hosts a `/relay` proxy; defaults to true. */
  readonly hasRelay?: boolean;
  /** Whether the page's origin also hosts `/gw/<port>` and `/loopback/<port>` bridges; defaults to `hasRelay`. */
  readonly hasGateway?: boolean;
  /** Running build and release metadata embedded in the page, shown in the header. */
  readonly appVersion?: AppVersionInfo;
  /** Checks whether a newer build has been deployed; omitted when update polling is off. */
  readonly checkForUpdate?: UpdateChecker;
  /** Applies an update (reloading the page); defaults to updating any service worker and reloading. */
  readonly applyUpdate?: (target: Readonly<AppVersionInfo>) => void;
  /** Interval in milliseconds between automatic update checks. */
  readonly updateIntervalMs?: number;
}

/** One run's frame, whose messages carry the number of the run they came from, so the page tells a session shown from one that runs parked. */
export function LiveRun({
  run,
  onFrame,
  input,
}: Readonly<{
  run: Run;
  onFrame: (message: FrameMessage, run: number) => void;
  input: Channel<TerminalInput> | undefined;
}>): ReactElement {
  const onMessage = useCallback(
    (message: FrameMessage) => {
      onFrame(message, run.id);
    },
    [onFrame, run.id],
  );

  return <RunnerFrame run={run} onMessage={onMessage} input={input} />;
}

/** The radix that writes a time as the short text a session name ends in. */
export const BASE_36 = 36;

/** How long the registry and platform must stand still before the releases are listed again, so typing a registry does not ask for each prefix. */
const LIST_DEBOUNCE_MS = 500;

/** How often the loading status refreshes the elapsed seconds counter. */
export const LOADING_TICK_MS = 1000;

/** The releases a registry lists for a platform, read again when either changes, and why they could not be read. */
export function useReleases(
  list: ReleaseLister,
  registry: string,
  platform: CodeChoice["platform"],
): { list: readonly ListedRelease[]; error: string | null } {
  const [found, setFound] = useState<{ list: readonly ListedRelease[]; error: string | null }>({
    list: [],
    error: null,
  });
  useEffect(() => {
    let current = true;
    const timer = setTimeout(() => {
      list({ registry, platform }).then(
        (releases) => {
          if (current) setFound({ list: releases, error: null });
        },
        (error: unknown) => {
          if (current) {
            setFound({ list: [], error: error instanceof Error ? error.message : String(error) });
          }
        },
      );
    }, LIST_DEBOUNCE_MS);

    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [list, registry, platform]);

  return found;
}

/** What the page shows of a session's files: the starting files while the session holds none. */
export function filesOrStarting(files: Readonly<Files>): Files {
  return Object.keys(files).length === 0 ? STARTING_FILES : files;
}

/** Reads the browser's OPFS download and bundle cache sizes when OPFS is available, or returns `null`. */
export async function readOpfsCacheSummary(): Promise<OpfsCacheSummary | null> {
  const storage: StorageManager | undefined =
    typeof navigator === "undefined" ? undefined : navigator.storage;
  if (storage === undefined || typeof Reflect.get(storage, "getDirectory") !== "function") {
    return null;
  }
  try {
    return await inspectOpfsCaches(storage);
  } catch {
    return null;
  }
}

/** Computes the `/work/` file paths added or modified relative to `baseline`. */
export function diffModifiedWorkPaths(
  baseline: Readonly<Files>,
  current: Readonly<Files>,
): ReadonlySet<string> {
  const changed = new Set<string>();
  for (const [filePath, content] of Object.entries(current)) {
    if (filePath.startsWith("/work/") && baseline[filePath] !== content) {
      changed.add(filePath);
    }
  }

  return changed;
}
