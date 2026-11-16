import {
  assignVars,
  createGlobalTheme,
  createThemeContract,
  globalStyle,
} from "@vanilla-extract/css";

/** Every colour, font and size the page uses. Components read only these variables, so a theme replaces them without touching a component. */
export const vars = createThemeContract({
  color: {
    accent: null,
    onAccent: null,
    background: null,
    border: null,
    danger: null,
    muted: null,
    panel: null,
    success: null,
    text: null,
    userFill: null,
  },
  font: { mono: null, small: null, ui: null },
  size: { gap: null, inset: null, radius: null },
});

const fonts = {
  mono: "ui-monospace, SFMono-Regular, Menlo, monospace",
  small: "12px",
  ui: "15px/1.5 system-ui, sans-serif",
};
const sizes = { gap: "8px", inset: "16px", radius: "8px" };

const light = {
  accent: "#c15f3c",
  onAccent: "#ffffff",
  background: "#faf9f5",
  border: "#e1ded3",
  danger: "#b3372c",
  muted: "#77756e",
  panel: "#ffffff",
  success: "#2f7d4f",
  text: "#1f1e1d",
  userFill: "#efece1",
};

const dark = {
  accent: "#e07b55",
  onAccent: "#1b1a18",
  background: "#1b1a18",
  border: "#38362f",
  danger: "#ef7d70",
  muted: "#98958b",
  panel: "#232220",
  success: "#6cc08a",
  text: "#ecebe6",
  userFill: "#2c2a26",
};

createGlobalTheme(":root", vars, { color: light, font: fonts, size: sizes });

globalStyle(":root", {
  colorScheme: "light dark",
  "@media": { "(prefers-color-scheme: dark)": { vars: assignVars(vars.color, dark) } },
});

/** A theme chosen on purpose, with a `data-theme` attribute on the root, wins over the browser's colour scheme. Storybook sets it; the page does not. */
globalStyle(':root[data-theme="light"]', {
  colorScheme: "light",
  vars: assignVars(vars.color, light),
});
globalStyle(':root[data-theme="dark"]', {
  colorScheme: "dark",
  vars: assignVars(vars.color, dark),
});
