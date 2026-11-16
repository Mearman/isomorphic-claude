import { style, styleVariants } from "@vanilla-extract/css";
import { vars } from "../tokens.css.ts";

const focusRing = { outline: `2px solid ${vars.color.accent}`, outlineOffset: "1px" };

/** The base look of a button: a quiet outline. */
const button = style({
  background: "transparent",
  border: `1px solid ${vars.color.border}`,
  borderRadius: vars.size.radius,
  color: vars.color.text,
  cursor: "pointer",
  font: "inherit",
  padding: "6px 14px",
  selectors: {
    "&[data-disabled]": { cursor: "default", opacity: 0.45 },
    "&[data-focus-visible]": focusRing,
  },
});

/** A button by how much it asks for the eye. */
export const buttonVariant = styleVariants({
  plain: [button],
  primary: [
    button,
    { background: vars.color.accent, borderColor: vars.color.accent, color: vars.color.onAccent },
  ],
});

/** A label above or beside the control it names. */
export const field = style({ alignItems: "center", display: "flex", gap: "4px" });
export const fieldStack = style({ display: "flex", flex: 1, minWidth: 0 });
export const fieldLabel = style({ color: vars.color.muted, fontSize: vars.font.small });
export const input = style({
  background: vars.color.panel,
  border: `1px solid ${vars.color.border}`,
  borderRadius: "5px",
  color: "inherit",
  font: "inherit",
  fontSize: vars.font.small,
  padding: "2px 6px",
  selectors: { "&[data-focused]": { borderColor: vars.color.accent, outline: "none" } },
});

/** A box that grows with its text and has no border of its own. */
export const textArea = style({
  background: "transparent",
  border: 0,
  color: "inherit",
  flex: 1,
  font: "inherit",
  maxHeight: "40vh",
  minHeight: "24px",
  outline: 0,
  resize: "none",
  selectors: { "&[data-focused]": { outline: "none" } },
  // The box grows with its text, as the earlier page's script did.
  fieldSizing: "content",
});

export const disclosureTrigger = style({
  background: "transparent",
  border: 0,
  color: "inherit",
  cursor: "pointer",
  font: "inherit",
  padding: "2px",
  textAlign: "left",
  selectors: { "&[data-focus-visible]": focusRing },
});

/** A button that stays pressed: the look of one that is off, and of one that is on. */
export const toggle = style({
  background: "transparent",
  border: `1px solid ${vars.color.border}`,
  borderRadius: vars.size.radius,
  color: vars.color.text,
  cursor: "pointer",
  font: "inherit",
  fontSize: vars.font.small,
  padding: "2px 10px",
  selectors: {
    "&[data-selected]": {
      background: vars.color.accent,
      borderColor: vars.color.accent,
      color: vars.color.onAccent,
    },
    "&[data-disabled]": { cursor: "default", opacity: 0.45 },
    "&[data-focus-visible]": focusRing,
  },
});

/** The box that shows the chosen value of a list and opens the list. */
export const choiceTrigger = style({
  background: vars.color.panel,
  border: `1px solid ${vars.color.border}`,
  borderRadius: "5px",
  color: "inherit",
  cursor: "pointer",
  font: "inherit",
  fontSize: vars.font.small,
  padding: "2px 6px",
  selectors: { "&[data-focus-visible]": focusRing },
});

/** The list of values that opens from a choice. */
export const choicePopover = style({
  background: vars.color.panel,
  border: `1px solid ${vars.color.border}`,
  borderRadius: "5px",
  minWidth: "var(--trigger-width)",
});

export const choiceList = style({ fontSize: vars.font.small, outline: "none", padding: "2px" });

export const choiceItem = style({
  borderRadius: "4px",
  cursor: "pointer",
  outline: "none",
  padding: "2px 8px",
  selectors: {
    "&[data-focused]": { background: vars.color.userFill },
    "&[data-selected]": { color: vars.color.accent, fontWeight: 600 },
  },
});
