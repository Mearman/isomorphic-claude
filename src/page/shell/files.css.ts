import { style } from "@vanilla-extract/css";
import { vars } from "../tokens.css.ts";

export const file = style({
  background: vars.color.panel,
  border: `1px solid ${vars.color.border}`,
  borderRadius: "6px",
  marginBottom: vars.size.gap,
});
export const path = style({
  borderBottom: `1px solid ${vars.color.border}`,
  color: vars.color.muted,
  font: `12px ${vars.font.mono}`,
  padding: "4px 8px",
});
export const body = style({
  font: `12.5px/1.45 ${vars.font.mono}`,
  margin: 0,
  maxHeight: "220px",
  overflow: "auto",
  overflowWrap: "anywhere",
  padding: "7px 8px",
  whiteSpace: "pre-wrap",
});
export const raw = style({ color: vars.color.muted, fontSize: vars.font.small });
export const rawOutput = style({
  font: `12px ${vars.font.mono}`,
  maxHeight: "20vh",
  overflow: "auto",
  overflowWrap: "anywhere",
  whiteSpace: "pre-wrap",
});
