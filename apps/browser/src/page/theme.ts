import { createTheme, type CSSVariablesResolver, type MantineColorsTuple } from "@mantine/core";

/** The shade index of {@link TERRACOTTA} used as the primary accent in light mode (`#c15f3c`). */
const LIGHT_ACCENT_SHADE = 6;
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

/** The Mantine theme for the chat page: warm terracotta accent, system UI and monospace stacks, and compact spacing. */
export const theme = createTheme({
  primaryColor: "terracotta",
  primaryShade: { light: LIGHT_ACCENT_SHADE, dark: DARK_ACCENT_SHADE },
  defaultRadius: "md",
  fontFamily: "system-ui, sans-serif",
  fontFamilyMonospace: "ui-monospace, SFMono-Regular, Menlo, monospace",
  fontSizes: { xs: "12px", sm: "13px", md: "15px", lg: "16px", xl: "18px" },
  lineHeights: { xs: "1.4", sm: "1.45", md: "1.5", lg: "1.55", xl: "1.6" },
  spacing: { xs: "8px", sm: "12px", md: "16px", lg: "20px", xl: "24px" },
  radius: { xs: "4px", sm: "5px", md: "8px", lg: "10px", xl: "12px" },
  colors: { terracotta: TERRACOTTA },
});

/** Semantic light and dark surface, border, and status CSS variables injected by `MantineProvider`. */
export const resolveThemeVariables: CSSVariablesResolver = () => ({
  variables: {},
  light: {
    "--mantine-primary-color-contrast": "#ffffff",
    "--mantine-color-body": "#faf9f5",
    "--mantine-color-text": "#1f1e1d",
    "--mantine-color-dimmed": "#77756e",
    "--mantine-color-placeholder": "#77756e",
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
