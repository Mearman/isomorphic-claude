import { useState, type ReactElement } from "react";
import {
  Anchor,
  Badge,
  Box,
  Group,
  Text,
  Title,
  Tooltip,
  useMantineColorScheme,
  type MantineColorScheme,
} from "@mantine/core";
import { describeVersionAge, type AppVersionInfo } from "../app-version.ts";
import { Button } from "../controls/Button.tsx";
import { describeSource, type Source } from "../latest/source.ts";
import { statusDot } from "../page.css.ts";

/** Font weight for the main page title. */
const TITLE_WEIGHT = 600;
/** Regular font weight for monospace status and version badges. */
const BADGE_WEIGHT = 400;

/** Next colour scheme in the cycle from auto to light to dark. */
const NEXT_COLOR_SCHEME: Readonly<Record<MantineColorScheme, MantineColorScheme>> = {
  auto: "light",
  light: "dark",
  dark: "auto",
};

/** Short visible label shown on `#color-scheme-toggle` for each colour scheme. */
const COLOR_SCHEME_LABELS: Readonly<Record<MantineColorScheme, string>> = {
  auto: "Theme: Auto",
  light: "Theme: Light",
  dark: "Theme: Dark",
};

/** Accessible label for `#color-scheme-toggle` naming both the active scheme and the next step. */
const COLOR_SCHEME_ARIA_LABELS: Readonly<Record<MantineColorScheme, string>> = {
  auto: "Theme: Auto, switch to light mode",
  light: "Theme: Light, switch to dark mode",
  dark: "Theme: Dark, switch to auto mode",
};

/** The properties of a {@link Header}. */
export interface HeaderProps {
  /** The run status line: idle, running, the exit of the last process or why it stopped. */
  readonly status: string;
  /** Whether a process is running, which marks the status line as live. */
  readonly running: boolean;
  /** The Claude Code version messages run on, once it has loaded; none before that. */
  readonly source?: Source | null;
  /** The running web application's version and release metadata, when embedded in the build. */
  readonly appVersion?: AppVersionInfo | null;
  /** Metadata of a newer deployed build detected by auto-update polling, when awaiting reload. */
  readonly availableUpdate?: AppVersionInfo | null;
  /** Applies the available update by refreshing service worker state and reloading the page. */
  readonly onApplyUpdate?: () => void;
  /** Verified fallback Claude Code version offered as a manual switch when loading another version fails. */
  readonly fallbackVersion?: string | null;
  /** Switches the chosen Claude Code version to `version` after a load failure. */
  readonly onSwitchVersion?: (version: string) => void;
}

/** Displays a version tag (linking to its GitHub Release when available) with a live relative-age tooltip on hover or focus. */
function VersionBadge({
  id,
  info,
  inline = false,
}: Readonly<{
  id?: string;
  info: AppVersionInfo;
  inline?: boolean;
}>): ReactElement {
  const [hoveredAt, setHoveredAt] = useState(() => Date.now());
  const refreshAge = (): void => {
    setHoveredAt(Date.now());
  };

  return (
    <Tooltip
      label={describeVersionAge(info, hoveredAt)}
      withArrow
      events={{ hover: true, focus: true, touch: true }}
    >
      {inline ? (
        info.releaseUrl === null ? (
          <Text
            {...(id === undefined ? {} : { id })}
            span
            ff="monospace"
            fz="xs"
            onMouseEnter={refreshAge}
          >
            {info.version}
          </Text>
        ) : (
          <Anchor
            {...(id === undefined ? {} : { id })}
            href={info.releaseUrl}
            target="_blank"
            rel="noopener noreferrer"
            c="inherit"
            td="underline"
            ff="monospace"
            fz="xs"
            onMouseEnter={refreshAge}
            onFocus={refreshAge}
          >
            {info.version}
          </Anchor>
        )
      ) : info.releaseUrl === null ? (
        <Badge
          {...(id === undefined ? {} : { id })}
          component="span"
          variant="default"
          size="sm"
          radius="sm"
          ff="monospace"
          tt="none"
          fw={BADGE_WEIGHT}
          onMouseEnter={refreshAge}
        >
          {info.version}
        </Badge>
      ) : (
        <Badge
          {...(id === undefined ? {} : { id })}
          component="a"
          href={info.releaseUrl}
          target="_blank"
          rel="noopener noreferrer"
          variant="default"
          size="sm"
          radius="sm"
          ff="monospace"
          tt="none"
          fw={BADGE_WEIGHT}
          onMouseEnter={refreshAge}
          onFocus={refreshAge}
        >
          {info.version}
        </Badge>
      )}
    </Tooltip>
  );
}

/** Cycles Mantine's colour scheme across auto, light and dark modes. */
function ColorSchemeToggle(): ReactElement {
  const { colorScheme, setColorScheme } = useMantineColorScheme();
  const nextScheme = NEXT_COLOR_SCHEME[colorScheme];

  return (
    <Button
      id="color-scheme-toggle"
      size="xs"
      variant="plain"
      aria-label={COLOR_SCHEME_ARIA_LABELS[colorScheme]}
      onClick={() => {
        setColorScheme(nextScheme);
      }}
    >
      {COLOR_SCHEME_LABELS[colorScheme]}
    </Button>
  );
}

/** The page title, optional app version and update notice, the newest run's status line, the active Claude Code source, and the colour scheme toggle. */
export function Header({
  status,
  running,
  source = null,
  appVersion = null,
  availableUpdate = null,
  onApplyUpdate,
  fallbackVersion = null,
  onSwitchVersion,
}: HeaderProps): ReactElement {
  return (
    <Group component="header" align="center" gap="sm" wrap="wrap">
      <Title order={1} size="h5" fw={TITLE_WEIGHT}>
        Claude Code in the browser
      </Title>
      {appVersion === null ? null : <VersionBadge id="app-version" info={appVersion} />}
      <Badge
        id="status"
        variant={running ? "light" : "default"}
        size="sm"
        radius="sm"
        ff="monospace"
        tt="none"
        fw={BADGE_WEIGHT}
        maw="100%"
        {...(running
          ? {
              color: "terracotta",
              leftSection: <Box component="span" aria-hidden="true" className={statusDot} />,
              "data-running": true,
            }
          : {})}
      >
        {status}
      </Badge>
      {fallbackVersion === null || onSwitchVersion === undefined ? null : (
        <Button
          id="use-verified-version"
          size="xs"
          variant="plain"
          onClick={() => {
            onSwitchVersion(fallbackVersion);
          }}
        >
          Switch to verified ({fallbackVersion})
        </Button>
      )}
      {source === null ? null : (
        <Text id="source" span size="xs" ff="monospace" c="dimmed">
          {describeSource(source)}
        </Text>
      )}
      <Group gap="xs" align="center" ml="auto" wrap="wrap">
        {availableUpdate === null ? null : (
          <Group id="app-update" role="status" gap="xs" align="center" wrap="nowrap">
            <Text span size="xs" ff="monospace" c="terracotta">
              Update <VersionBadge info={availableUpdate} inline /> available
            </Text>
            <Button id="app-update-reload" variant="primary" size="xs" onClick={onApplyUpdate}>
              Reload
            </Button>
          </Group>
        )}
        <ColorSchemeToggle />
      </Group>
    </Group>
  );
}
