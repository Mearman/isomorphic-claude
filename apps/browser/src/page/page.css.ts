import { keyframes, style } from "@vanilla-extract/css";
import { themeToVars } from "@mantine/vanilla-extract";
import { theme } from "./theme.ts";

const vars = themeToVars(theme);

/** Responsive CSS grid for the page shell: single column on narrow viewports, 3:1 split above `sm`. */
export const appGrid = style({
  display: "grid",
  gap: vars.spacing.md,
  gridTemplateColumns: "1fr",
  gridTemplateRows: "auto minmax(0, 1fr) auto",
  "@media": {
    [vars.largerThan("sm")]: {
      gridTemplateColumns: "minmax(0, 3fr) minmax(220px, 1fr)",
    },
  },
});

/** Grid track spanning all columns (header and bottom controls). */
export const gridFullRow = style({
  gridColumn: "1 / -1",
});

/** Scrollable pane that shrinks within the `minmax(0, 1fr)` grid row. */
export const scrollPane = style({
  minHeight: 0,
  overflow: "auto",
});

/** Preserves newlines and wraps long unbroken tokens in transcript messages and prose. */
export const preWrap = style({
  overflowWrap: "anywhere",
  whiteSpace: "pre-wrap",
});

/** Wraps long unbroken strings (such as JSON tool inputs) inside narrow flex rows. */
export const wrapAnywhere = style({
  overflowWrap: "anywhere",
});

const pulse = keyframes({
  "50%": { opacity: 0.25 },
});

/** Subtle pulsing dot indicator rendered inside `#status` `leftSection` while a run is active. */
export const statusDot = style({
  animation: `${pulse} 1s infinite`,
  backgroundColor: "currentColor",
  borderRadius: "50%",
  display: "inline-block",
  height: "0.375rem",
  width: "0.375rem",
});
