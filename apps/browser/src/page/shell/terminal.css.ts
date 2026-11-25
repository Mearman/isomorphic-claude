import { style } from "@vanilla-extract/css";

/** The room the transcript has, holding the terminal; it scrolls when the terminal is larger. */
export const terminal = style({ minHeight: 0, overflow: "auto" });
