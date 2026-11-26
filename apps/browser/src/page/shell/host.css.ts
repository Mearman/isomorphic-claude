import { style } from "@vanilla-extract/css";
import { vars } from "../tokens.css.ts";

export const panel = style({
  background: vars.color.panel,
  border: `1px solid ${vars.color.border}`,
  borderRadius: "10px",
  display: "grid",
  gap: vars.size.gap,
  padding: vars.size.gap,
});
export const request = style({ alignItems: "center", display: "flex", gap: vars.size.gap });
export const asked = style({
  flex: 1,
  font: `13px/1.45 ${vars.font.mono}`,
  overflowWrap: "anywhere",
});
export const shown = style({ color: vars.color.muted, margin: 0, paddingLeft: "18px" });
