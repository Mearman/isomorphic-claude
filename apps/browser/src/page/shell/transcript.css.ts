import { globalStyle, style, styleVariants } from "@vanilla-extract/css";
import { vars } from "../tokens.css.ts";

export const output = style({ minHeight: "160px", overflow: "auto", padding: "4px 2px 12px" });
export const turn = style({ marginBottom: "18px" });
export const user = style({
  background: vars.color.userFill,
  borderRadius: vars.size.radius,
  overflowWrap: "anywhere",
  padding: "8px 12px",
  whiteSpace: "pre-wrap",
  "::before": { color: vars.color.muted, content: '"> "' },
});
export const text = style({ overflowWrap: "anywhere", padding: "6px 2px", whiteSpace: "pre-wrap" });

const toolBase = style({
  font: `13px/1.45 ${vars.font.mono}`,
  margin: "6px 0",
});
/** A tool call by its state: answered, failed or still running. */
export const tool = styleVariants({ ok: [toolBase], error: [toolBase], pending: [toolBase] });

/** The dot before a tool call's name takes the colour of its state. */
const DOT = '"\\25CF "';
globalStyle(`${tool.ok} button::before`, { color: vars.color.success, content: DOT });
globalStyle(`${tool.error} button::before`, { color: vars.color.danger, content: DOT });
globalStyle(`${tool.pending} button::before`, { color: vars.color.muted, content: DOT });
export const toolName = style({ fontWeight: 600 });
export const toolArgument = style({ color: vars.color.muted });
export const toolOutput = style({
  background: vars.color.panel,
  border: `1px solid ${vars.color.border}`,
  borderRadius: "6px",
  font: `12.5px/1.45 ${vars.font.mono}`,
  margin: "4px 0 4px 16px",
  maxHeight: "240px",
  overflow: "auto",
  overflowWrap: "anywhere",
  padding: "8px 10px",
  whiteSpace: "pre-wrap",
});

/** A line of small print under a turn, red when it reports a failure. */
export const meta = styleVariants({
  plain: { color: vars.color.muted, fontSize: vars.font.small, padding: "2px" },
  bad: { color: vars.color.danger, fontSize: vars.font.small, padding: "2px" },
});
