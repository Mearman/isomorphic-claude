import { style } from "@vanilla-extract/css";
import { vars } from "../tokens.css.ts";

export const options = style({
  alignItems: "center",
  color: vars.color.muted,
  display: "flex",
  flexWrap: "wrap",
  fontSize: vars.font.small,
  gap: "10px",
});
