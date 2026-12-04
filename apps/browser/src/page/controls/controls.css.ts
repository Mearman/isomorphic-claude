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
  fontWeight: 400,
  height: "auto",
  lineHeight: "normal",
  minHeight: "unset",
  padding: "6px 14px",
  selectors: {
    "&:hover:not(:disabled, [data-disabled])": {
      background: vars.color.userFill,
      color: vars.color.text,
    },
    "&:disabled, &[data-disabled]": {
      background: "transparent",
      borderColor: vars.color.border,
      color: vars.color.text,
      cursor: "default",
      opacity: 0.45,
    },
    "&:focus-visible": focusRing,
  },
});

/** A button by how much it asks for the eye. */
export const buttonVariant = styleVariants({
  plain: [button],
  primary: [
    button,
    {
      background: vars.color.accent,
      borderColor: vars.color.accent,
      color: vars.color.onAccent,
      selectors: {
        "&:hover:not(:disabled, [data-disabled])": {
          background: "var(--mantine-primary-color-filled-hover)",
          borderColor: "var(--mantine-primary-color-filled-hover)",
          color: vars.color.onAccent,
        },
        "&:disabled, &[data-disabled]": {
          background: vars.color.accent,
          borderColor: vars.color.accent,
          color: vars.color.onAccent,
          cursor: "default",
          opacity: 0.45,
        },
      },
    },
  ],
});

/** Allows long button labels to wrap cleanly instead of clipping at a single line. */
export const buttonLabel = style({
  height: "auto",
  overflow: "visible",
  whiteSpace: "normal",
});

/** A label beside the control it names. */
export const field = style({ alignItems: "center", display: "flex", gap: "4px" });
export const fieldStack = style({ display: "flex", flex: 1, minWidth: 0 });
export const fieldLabel = style({
  color: vars.color.muted,
  fontSize: vars.font.small,
  fontWeight: 400,
  lineHeight: "normal",
  whiteSpace: "nowrap",
});
export const input = style({
  background: vars.color.panel,
  border: `1px solid ${vars.color.border}`,
  borderRadius: "5px",
  color: vars.color.text,
  font: "inherit",
  fontSize: vars.font.small,
  height: "auto",
  lineHeight: "normal",
  minHeight: "unset",
  padding: "2px 6px",
  width: "auto",
  selectors: {
    "&:focus": { borderColor: vars.color.accent, outline: "none" },
    "&[data-error]": { borderColor: vars.color.danger, color: vars.color.danger },
    "&:disabled, &[data-disabled]": { opacity: 0.6 },
  },
});

/** A box that grows with its text and has no border of its own. */
export const textArea = style({
  background: "transparent",
  border: 0,
  color: "inherit",
  flex: 1,
  font: "inherit",
  height: "auto",
  lineHeight: "inherit",
  maxHeight: "40vh",
  minHeight: "24px",
  minWidth: 0,
  outline: 0,
  padding: 0,
  resize: "none",
  width: "auto",
  selectors: { "&:focus": { outline: "none" } },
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
  selectors: {
    "&:focus-visible": focusRing,
    "&:disabled, &[data-disabled]": { cursor: "default", opacity: 0.45 },
  },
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
  fontWeight: 400,
  height: "auto",
  lineHeight: "normal",
  minWidth: "unset",
  padding: "2px 10px",
  selectors: {
    "&:hover:not(:disabled, [data-disabled], [data-active])": {
      background: vars.color.userFill,
    },
    "&[data-active]": {
      background: vars.color.accent,
      borderColor: vars.color.accent,
      color: vars.color.onAccent,
    },
    "&[data-active]:hover:not(:disabled, [data-disabled])": {
      background: "var(--mantine-primary-color-filled-hover)",
      borderColor: "var(--mantine-primary-color-filled-hover)",
      color: vars.color.onAccent,
    },
    "&:disabled, &[data-disabled]": {
      background: "transparent",
      borderColor: vars.color.border,
      color: vars.color.text,
      cursor: "default",
      opacity: 0.45,
    },
    "&:focus-visible": focusRing,
  },
});

/** Removes Mantine's default fixed input height around a compact Choice trigger. */
export const choiceWrapper = style({
  lineHeight: "normal",
});

/** The box that shows the chosen value of a list and opens the list. */
export const choiceTrigger = style({
  background: vars.color.panel,
  border: `1px solid ${vars.color.border}`,
  borderRadius: "5px",
  color: vars.color.text,
  cursor: "pointer",
  font: "inherit",
  fontSize: vars.font.small,
  height: "auto",
  lineHeight: "normal",
  minHeight: "unset",
  paddingBlock: "2px",
  paddingInlineEnd: "22px",
  paddingInlineStart: "6px",
  width: "auto",
  selectors: {
    "&:focus-visible": focusRing,
    "&[data-expanded]": { borderColor: vars.color.accent },
  },
});

/** The list of values that opens from a choice. */
export const choicePopover = style({
  background: vars.color.panel,
  border: `1px solid ${vars.color.border}`,
  borderRadius: "5px",
  padding: "2px",
});

export const choiceList = style({ fontSize: vars.font.small, outline: "none" });

export const choiceItem = style({
  borderRadius: "4px",
  color: vars.color.text,
  cursor: "pointer",
  outline: "none",
  padding: "2px 8px",
  selectors: {
    "&:hover, &[data-combobox-selected]": {
      background: vars.color.userFill,
      color: vars.color.text,
    },
    "&[data-combobox-active]": { color: vars.color.accent, fontWeight: 600 },
    "&[data-combobox-active][data-combobox-selected]": {
      background: vars.color.userFill,
      color: vars.color.accent,
    },
  },
});
