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

export const compat = style({
  color: vars.color.muted,
  font: `12px ${vars.font.mono}`,
  selectors: {
    '&[data-compat="verified"]': { color: vars.color.muted },
    '&[data-compat="tag"], &[data-compat="untested-newer"], &[data-compat="untested-older"]': {
      color: vars.color.accent,
    },
    '&[data-compat="known-broken"]': { color: vars.color.danger },
  },
});
