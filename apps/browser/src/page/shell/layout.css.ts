import { keyframes, style } from "@vanilla-extract/css";
import { vars } from "../tokens.css.ts";

const SMALL_SCREEN = "(max-width: 800px)";

export const app = style({
  display: "grid",
  gap: "16px",
  gridTemplateColumns: "minmax(0, 3fr) minmax(220px, 1fr)",
  gridTemplateRows: "auto minmax(0, 1fr) auto",
  height: "100vh",
  margin: "0 auto",
  maxWidth: "1180px",
  padding: "12px 16px 16px",
  "@media": {
    [SMALL_SCREEN]: { gridTemplateColumns: "1fr", height: "auto" },
  },
});

export const header = style({
  alignItems: "baseline",
  display: "flex",
  flexWrap: "wrap",
  gap: "12px",
  gridColumn: "1 / -1",
});

export const title = style({ fontSize: "16px", fontWeight: 600, margin: 0 });

const pulse = keyframes({ "50%": { opacity: 0.25 } });

export const status = style({
  color: vars.color.muted,
  font: `12px ${vars.font.mono}`,
  selectors: {
    "&[data-running]::before": {
      animation: `${pulse} 1s infinite`,
      color: vars.color.accent,
      content: '"\\25CF "',
    },
  },
});

export const source = style({
  color: vars.color.muted,
  font: `12px ${vars.font.mono}`,
  selectors: { '&[data-kind="fallback"]': { color: vars.color.danger } },
});

export const appVersion = style({
  border: `1px solid ${vars.color.border}`,
  borderRadius: vars.size.radius,
  color: vars.color.muted,
  font: `12px ${vars.font.mono}`,
  padding: "1px 6px",
  textDecoration: "none",
  selectors: {
    "&:hover, &:focus-visible": {
      borderColor: vars.color.accent,
      color: vars.color.accent,
      textDecoration: "underline",
    },
  },
});

export const updateNotice = style({
  alignItems: "center",
  color: vars.color.accent,
  display: "inline-flex",
  font: `12px ${vars.font.mono}`,
  gap: "8px",
  marginLeft: "auto",
});

export const updateLink = style({
  color: "inherit",
  font: "inherit",
  textDecoration: "underline",
});

export const side = style({ minHeight: 0, overflow: "auto" });
export const sideTitle = style({
  color: vars.color.muted,
  fontSize: vars.font.small,
  fontWeight: 600,
  letterSpacing: ".04em",
  margin: "0 0 6px",
  textTransform: "uppercase",
});
export const bottom = style({ display: "grid", gap: vars.size.gap, gridColumn: "1 / -1" });
