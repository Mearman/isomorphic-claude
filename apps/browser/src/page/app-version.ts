import { z } from "zod";

/** File name emitted beside `index.html` and polled by the page to detect new builds. */
export const APP_VERSION_FILE = "app-version.json";

/** Schema for the build and release metadata describing the deployed web application. */
export const appVersionSchema = z.object({
  version: z.string().min(1),
  tag: z.string().min(1).nullable(),
  releaseUrl: z.url().nullable(),
  releasedAt: z.string().min(1),
  commit: z.string().min(1).nullable(),
  builtAt: z.string().min(1),
});

/** Build and release metadata for the deployed browser application. */
export type AppVersionInfo = z.infer<typeof appVersionSchema>;

const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const MINUTES_PER_HOUR = 60;
const HOURS_PER_DAY = 24;
const DAYS_PER_MONTH = 30;
const DAYS_PER_YEAR = 365;

const SECONDS_PER_HOUR = SECONDS_PER_MINUTE * MINUTES_PER_HOUR;
const SECONDS_PER_DAY = SECONDS_PER_HOUR * HOURS_PER_DAY;
const SECONDS_PER_MONTH = SECONDS_PER_DAY * DAYS_PER_MONTH;
const SECONDS_PER_YEAR = SECONDS_PER_DAY * DAYS_PER_YEAR;

const JUST_NOW_LIMIT_S = 45;
const ONE_MINUTE_LIMIT_S = 90;
const MINUTES_LIMIT_M = 45;
const ONE_HOUR_LIMIT_M = 90;
const HOURS_LIMIT_H = 22;
const ONE_DAY_LIMIT_H = 36;
const DAYS_LIMIT_D = 26;
const ONE_MONTH_LIMIT_D = 45;
const MONTHS_LIMIT_D = 320;
const ONE_YEAR_LIMIT_D = 540;

const UTC_MINUTE_PREFIX_LENGTH = 16;

/** Stable identifier distinguishing one built artefact from another even within the same version tag. */
export function buildKeyOf(info: Readonly<AppVersionInfo>): string {
  return `${info.version}|${info.commit ?? ""}|${info.builtAt}`;
}

/** Whether `remote` describes a different build from `current`. */
export function isUpdateAvailable(
  current: Readonly<AppVersionInfo>,
  remote: Readonly<AppVersionInfo>,
): boolean {
  return buildKeyOf(current) !== buildKeyOf(remote);
}

/** Formats the elapsed time between `isoTimestamp` and `nowMs` in human units. */
export function formatAge(isoTimestamp: string, nowMs: number): string {
  const thenMs = Date.parse(isoTimestamp);
  if (Number.isNaN(thenMs)) return "unknown age";
  const elapsedSeconds = Math.max(0, Math.floor((nowMs - thenMs) / MS_PER_SECOND));
  if (elapsedSeconds < JUST_NOW_LIMIT_S) return "just now";
  if (elapsedSeconds < ONE_MINUTE_LIMIT_S) return "1 minute ago";
  const minutes = Math.round(elapsedSeconds / SECONDS_PER_MINUTE);
  if (minutes < MINUTES_LIMIT_M) return `${String(minutes)} minutes ago`;
  if (minutes < ONE_HOUR_LIMIT_M) return "1 hour ago";
  const hours = Math.round(elapsedSeconds / SECONDS_PER_HOUR);
  if (hours < HOURS_LIMIT_H) return `${String(hours)} hours ago`;
  if (hours < ONE_DAY_LIMIT_H) return "1 day ago";
  const days = Math.round(elapsedSeconds / SECONDS_PER_DAY);
  if (days < DAYS_LIMIT_D) return `${String(days)} days ago`;
  if (days < ONE_MONTH_LIMIT_D) return "1 month ago";
  if (days < MONTHS_LIMIT_D) {
    const months = Math.max(1, Math.round(elapsedSeconds / SECONDS_PER_MONTH));

    return `${String(months)} months ago`;
  }
  if (days < ONE_YEAR_LIMIT_D) return "1 year ago";
  const years = Math.max(1, Math.round(elapsedSeconds / SECONDS_PER_YEAR));

  return `${String(years)} years ago`;
}

/** Formats an ISO timestamp as a concise UTC date and time, or returns empty on invalid input. */
export function formatUtcTimestamp(isoTimestamp: string): string {
  const parsedMs = Date.parse(isoTimestamp);
  if (Number.isNaN(parsedMs)) return "";

  return `${new Date(parsedMs).toISOString().slice(0, UTC_MINUTE_PREFIX_LENGTH).replace("T", " ")} UTC`;
}

/** Formats the hover tooltip describing how old the running release or build is. */
export function describeVersionAge(info: Readonly<AppVersionInfo>, nowMs: number): string {
  if (info.tag !== null && info.version === info.tag) {
    const utc = formatUtcTimestamp(info.releasedAt);
    const age = formatAge(info.releasedAt, nowMs);

    return utc === "" ? `Released ${age}` : `Released ${age} (${utc})`;
  }
  if (info.tag !== null) {
    return `Built ${formatAge(info.builtAt, nowMs)} · ${info.tag} released ${formatAge(info.releasedAt, nowMs)}`;
  }
  const utc = formatUtcTimestamp(info.builtAt);
  const age = formatAge(info.builtAt, nowMs);

  return utc === "" ? `Built ${age}` : `Built ${age} (${utc})`;
}
