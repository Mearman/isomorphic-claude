import type { ReactElement } from "react";
import { Alert, Badge, Group, Paper, Progress, Stack, Text } from "@mantine/core";
import { LATEST_STAGES, type LatestStage } from "claude-runtime/latest/errors.ts";
import { Button } from "../controls/Button.tsx";
import { describeLoading, type LoadFailed, type Loading } from "../latest/source.ts";

const FULL_PROGRESS = 100;
const STAGE_PERCENT_STEP = 20;
const MIN_VISIBLE_PROGRESS = 5;
const TITLE_WEIGHT = 600;
const BADGE_WEIGHT = 500;
const HEADER_LINE_GAP = 2;

const STAGE_LABELS: Readonly<Record<LatestStage, string>> = {
  packument: "Resolve release",
  download: "Download executable",
  extract: "Extract modules",
  bundle: "Prepare browser runtime",
  smoke: "Smoke test CLI",
};

/** The properties of a {@link LoadProgressCard}. */
export interface LoadProgressCardProps {
  /** Requested Claude Code version or dist-tag (for example `latest` or `2.1.337`). */
  readonly version: string;
  /** Active download/build stage while loading, or `null` when idle or ready. */
  readonly loading: Loading | null;
  /** Last load failure, or `null` when loading or ready. */
  readonly failed: LoadFailed | null;
  /** Whole seconds spent in the current loading stage. */
  readonly elapsedSeconds?: number;
  /** Verified fallback version offered if the chosen version failed. */
  readonly fallbackVersion?: string | null;
  /** Cancels the active load. */
  readonly onCancel?: () => void;
  /** Retries loading the requested version after a failure. */
  readonly onRetry?: () => void;
  /** Switches to `version` after a failure. */
  readonly onSwitchVersion?: (version: string) => void;
}

/** Computes a bounded 0..100 progress percentage across the five loading stages. */
function progressValue(loading: Loading): number {
  const index = LATEST_STAGES.indexOf(loading.stage);
  const base = (index >= 0 ? index : 0) * STAGE_PERCENT_STEP;
  if (loading.stage === "download") {
    if (loading.downloadFromCache === true) return base + STAGE_PERCENT_STEP;
    if (loading.total !== undefined && loading.total > 0) {
      const ratio = Math.min(1, loading.read / loading.total);

      return Math.min(FULL_PROGRESS, Math.round(base + ratio * STAGE_PERCENT_STEP));
    }
  }

  return Math.max(MIN_VISIBLE_PROGRESS, base);
}

/** Extracts the first readable line of a stage failure message. */
function firstErrorLine(message: string): string {
  return message.split("\n", 1)[0] ?? message;
}

/**
 * Dedicated in-pane progress and recovery card displayed while downloading, caching, and preparing a Claude Code release.
 */
export function LoadProgressCard({
  version,
  loading,
  failed,
  elapsedSeconds = 0,
  fallbackVersion = null,
  onCancel,
  onRetry,
  onSwitchVersion,
}: LoadProgressCardProps): ReactElement | null {
  if (loading === null && failed === null) return null;

  if (loading !== null) {
    const activeIndex = LATEST_STAGES.indexOf(loading.stage);
    const percent = progressValue(loading);

    return (
      <Paper id="load-progress" role="status" aria-live="polite" withBorder p="md" radius="md">
        <Stack gap="sm">
          <Group justify="space-between" align="center" wrap="wrap" gap="xs">
            <Stack gap={HEADER_LINE_GAP}>
              <Text size="sm" fw={TITLE_WEIGHT}>
                {`Preparing Claude Code (${version})`}
              </Text>
              <Text size="xs" ff="monospace" c="dimmed">
                {describeLoading(loading, elapsedSeconds)}
              </Text>
            </Stack>
            {onCancel === undefined ? null : (
              <Button size="xs" variant="plain" onClick={onCancel}>
                Cancel
              </Button>
            )}
          </Group>

          <Progress
            value={percent}
            size="sm"
            radius="xl"
            color="terracotta"
            animated={percent < FULL_PROGRESS}
            aria-label="Claude Code setup progress"
          />

          <Group gap="xs" wrap="wrap">
            {LATEST_STAGES.map((stage, index) => {
              const state =
                index < activeIndex ? "done" : index === activeIndex ? "active" : "pending";
              const variant =
                state === "done" ? "light" : state === "active" ? "filled" : "outline";
              const color = state === "pending" ? "gray" : "terracotta";

              return (
                <Badge
                  key={stage}
                  size="xs"
                  radius="sm"
                  variant={variant}
                  color={color}
                  fw={BADGE_WEIGHT}
                  data-stage={stage}
                  data-state={state}
                >
                  {STAGE_LABELS[stage]}
                </Badge>
              );
            })}
          </Group>

          <Text size="xs" c="dimmed">
            Downloaded releases and patched modules are cached in your browser (OPFS) so repeat
            loads start quickly.
          </Text>
        </Stack>
      </Paper>
    );
  }

  if (failed === null) return null;

  return (
    <Alert
      id="load-error"
      role="alert"
      color="red"
      variant="light"
      radius="md"
      title={`Could not load Claude Code (${version})`}
    >
      <Stack gap="xs">
        <Group gap="xs" align="center" wrap="wrap">
          <Badge size="xs" radius="sm" color="red" variant="filled">
            {failed.stage}
          </Badge>
          <Text size="sm">{firstErrorLine(failed.message)}</Text>
        </Group>
        <Group gap="xs" wrap="wrap">
          {onRetry === undefined ? null : (
            <Button size="xs" variant="primary" onClick={onRetry}>
              Try again
            </Button>
          )}
          {fallbackVersion === null || onSwitchVersion === undefined ? null : (
            <Button
              size="xs"
              variant="plain"
              onClick={() => {
                onSwitchVersion(fallbackVersion);
              }}
            >
              {`Switch to verified (${fallbackVersion})`}
            </Button>
          )}
        </Group>
      </Stack>
    </Alert>
  );
}
