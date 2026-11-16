import { style } from "@vanilla-extract/css";
import { vars } from "../tokens.css.ts";

export const box = style({
  alignItems: "flex-end",
  background: vars.color.panel,
  border: `1px solid ${vars.color.border}`,
  borderRadius: "10px",
  display: "flex",
  gap: vars.size.gap,
  padding: vars.size.gap,
});
