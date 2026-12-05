import {
  Button,
  Code,
  Combobox,
  createTheme,
  InputBase,
  Paper,
  TextInput,
  Toggle,
  type CSSVariablesResolver,
  type MantineColorsTuple,
} from "@mantine/core";
import { themeToVars } from "@mantine/vanilla-extract";

/** The shade index of {@link TERRACOTTA} used as the primary accent in light mode (`#a84e30`, WCAG AA 5.54:1 with white). */
const LIGHT_ACCENT_SHADE = 7;
/** The shade index of {@link TERRACOTTA} used as the primary accent in dark mode (`#e07b55`). */
const DARK_ACCENT_SHADE = 5;

const TERRACOTTA: MantineColorsTuple = [
  "#fdf2ee",
  "#f7dfd7",
  "#efbfb0",
  "#e89e87",
  "#e2886b",
  "#e07b55",
  "#c15f3c",
  "#a84e30",
  "#8f3f26",
  "#75311d",
];

/** Warm stone light-surface palette so Mantine defaults stay consistent with the parchment canvas. */
const STONE_GRAY: MantineColorsTuple = [
  "#f4f2eb",
  "#efece1",
  "#e8e5da",
  "#e1ded3",
  "#d5d1c4",
  "#a39f95",
  "#6b6962",
  "#53514c",
  "#363532",
  "#1f1e1d",
];

/** Warm charcoal dark-surface palette aligned with the dark body and panel tokens. */
const CHARCOAL_DARK: MantineColorsTuple = [
  "#ecebe6",
  "#cbc9c0",
  "#98958b",
  "#6f6c64",
  "#38362f",
  "#2c2a26",
  "#232220",
  "#1b1a18",
  "#161513",
  "#11100f",
];

/** Matches Mantine's `xs` Button and Input height (`1.875rem`) on `Toggle` controls. */
const COMPACT_CONTROL_HEIGHT = "calc(1.875rem * var(--mantine-scale))";

/** The Mantine theme for the chat page: warm terracotta accent, stone/charcoal surfaces, unified compact `xs` controls, and consistent radii. */
export const theme = createTheme({
  primaryColor: "terracotta",
  primaryShade: { light: LIGHT_ACCENT_SHADE, dark: DARK_ACCENT_SHADE },
  defaultRadius: "sm",
  cursorType: "pointer",
  fontFamily: "system-ui, sans-serif",
  fontFamilyMonospace: "ui-monospace, SFMono-Regular, Menlo, monospace",
  fontSizes: { xs: "12px", sm: "13px", md: "15px", lg: "16px", xl: "18px" },
  lineHeights: { xs: "1.4", sm: "1.45", md: "1.5", lg: "1.55", xl: "1.6" },
  spacing: { xs: "8px", sm: "12px", md: "16px", lg: "20px", xl: "24px" },
  radius: { xs: "4px", sm: "6px", md: "8px", lg: "10px", xl: "12px" },
  colors: { terracotta: TERRACOTTA, gray: STONE_GRAY, dark: CHARCOAL_DARK },
  components: {
    Button: Button.extend({
      defaultProps: { size: "xs" },
      vars: (_theme, props) =>
        props.variant === "filled"
          ? { root: { "--button-color": "var(--mantine-primary-color-contrast)" } }
          : { root: {} },
    }),
    Toggle: Toggle.extend({
      defaultProps: { size: "xs", autoWidth: true },
      vars: (_theme, props) =>
        props.size === undefined || props.size === "xs"
          ? { root: { "--toggle-size": COMPACT_CONTROL_HEIGHT } }
          : { root: {} },
    }),
    TextInput: TextInput.extend({
      defaultProps: { size: "xs" },
      styles: (_theme, props) =>
        props.inputSize === undefined ? {} : { input: { width: "auto", maxWidth: "100%" } },
    }),
    InputBase: InputBase.extend({
      defaultProps: { size: "xs" },
    }),
    Combobox: Combobox.extend({
      defaultProps: { size: "xs" },
    }),
    Paper: Paper.extend({
      defaultProps: { bg: "var(--mantine-color-default)" },
    }),
    Code: Code.extend({
      styles: (_theme, props) =>
        props.block === true ? { root: { overflowWrap: "anywhere", whiteSpace: "pre-wrap" } } : {},
    }),
  },
});

/** Type-safe CSS variable references derived from {@link theme} for `.css.ts` modules. */
export const vars = themeToVars(theme);

/** Semantic light and dark surface, border, and status CSS variables injected by `MantineProvider`. */
export const resolveThemeVariables: CSSVariablesResolver = () => ({
  variables: {},
  light: {
    "--mantine-primary-color-contrast": "#ffffff",
    "--mantine-color-body": "#faf9f5",
    "--mantine-color-text": "#1f1e1d",
    "--mantine-color-dimmed": "#6b6962",
    "--mantine-color-placeholder": "#6b6962",
    "--mantine-color-default": "#ffffff",
    "--mantine-color-default-hover": "#efece1",
    "--mantine-color-default-color": "#1f1e1d",
    "--mantine-color-default-border": "#e1ded3",
    "--mantine-color-error": "#b3372c",
    "--mantine-color-success": "#2f7d4f",
  },
  dark: {
    "--mantine-primary-color-contrast": "#1b1a18",
    "--mantine-color-body": "#1b1a18",
    "--mantine-color-text": "#ecebe6",
    "--mantine-color-dimmed": "#98958b",
    "--mantine-color-placeholder": "#98958b",
    "--mantine-color-default": "#232220",
    "--mantine-color-default-hover": "#2c2a26",
    "--mantine-color-default-color": "#ecebe6",
    "--mantine-color-default-border": "#38362f",
    "--mantine-color-error": "#ef7d70",
    "--mantine-color-success": "#6cc08a",
  },
});
