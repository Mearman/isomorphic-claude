import { themeToVars } from "@mantine/vanilla-extract";
import { theme } from "./theme.ts";

/** Mantine CSS variable references generated from {@link theme}. Kept module-local because vanilla-extract `.css.ts` exports must be plain serialisable values (no helper functions like `smallerThan`). */
const mantineVars = themeToVars(theme);

/** Every colour, font and size the page uses. Components read only these variables, so a theme replaces them without touching a component. */
export const vars = {
  color: {
    accent: mantineVars.colors.primary,
    onAccent: "var(--mantine-primary-color-contrast)",
    background: mantineVars.colors.body,
    border: mantineVars.colors.defaultBorder,
    danger: mantineVars.colors.error,
    muted: mantineVars.colors.dimmed,
    panel: mantineVars.colors.default,
    success: "var(--mantine-color-success)",
    text: mantineVars.colors.text,
    userFill: mantineVars.colors.defaultHover,
  },
  font: {
    mono: mantineVars.fontFamilyMonospace,
    small: mantineVars.fontSizes.xs,
    ui: `${mantineVars.fontSizes.md}/${mantineVars.lineHeight} ${mantineVars.fontFamily}`,
  },
  size: {
    gap: mantineVars.spacing.xs,
    inset: mantineVars.spacing.md,
    radius: mantineVars.radiusDefault,
  },
} as const;
