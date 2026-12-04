import { useState, type ReactElement } from "react";
import { Anchor, Tooltip } from "@mantine/core";
import { describeVersionAge, type AppVersionInfo } from "../app-version.ts";
import { Button } from "../controls/Button.tsx";
import { describeSource, type Source } from "../latest/source.ts";
import * as layout from "./layout.css.ts";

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
  className,
}: Readonly<{
  id?: string;
  info: AppVersionInfo;
  className: string;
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
      {info.releaseUrl === null ? (
        <span {...(id === undefined ? {} : { id })} className={className} onMouseEnter={refreshAge}>
          {info.version}
        </span>
      ) : (
        <Anchor
          {...(id === undefined ? {} : { id })}
          className={className}
          href={info.releaseUrl}
          target="_blank"
          rel="noopener noreferrer"
          onMouseEnter={refreshAge}
          onFocus={refreshAge}
        >
          {info.version}
        </Anchor>
      )}
    </Tooltip>
  );
}

/** The page title, optional app version and update notice, the newest run's status line, and the active Claude Code source. */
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
    <header className={layout.header}>
      <h1 className={layout.title}>Claude Code in the browser</h1>
      {appVersion === null ? null : (
        <VersionBadge id="app-version" info={appVersion} className={layout.appVersion} />
      )}
      <span id="status" className={layout.status} {...(running ? { "data-running": true } : {})}>
        {status}
      </span>
      {fallbackVersion === null || onSwitchVersion === undefined ? null : (
        <Button
          id="use-verified-version"
          variant="plain"
          onClick={() => {
            onSwitchVersion(fallbackVersion);
          }}
        >
          Switch to verified ({fallbackVersion})
        </Button>
      )}
      {source === null ? null : (
        <span id="source" className={layout.source}>
          {describeSource(source)}
        </span>
      )}
      {availableUpdate === null ? null : (
        <span id="app-update" className={layout.updateNotice} role="status">
          <span>
            Update <VersionBadge info={availableUpdate} className={layout.updateLink} /> available
          </span>
          <Button variant="primary" onClick={onApplyUpdate}>
            Reload
          </Button>
        </span>
      )}
    </header>
  );
}
