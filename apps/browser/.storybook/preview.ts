import { createElement } from "react";
import { MantineProvider } from "@mantine/core";
import "@mantine/core/styles.css";
import type { Decorator, Preview } from "@storybook/react-vite";
import { resolveThemeVariables, theme } from "../src/page/theme.ts";
import "../src/page/shell/layout.css.ts";
import "../src/page/tokens.css.ts";

/** The themes the toolbar offers: `system` follows the browser's colour scheme, as the page does. */
const THEMES = ["system", "light", "dark"] as const;

/** Wraps each story in `MantineProvider`, forwarding light/dark overrides or letting `system` track the browser scheme. */
const withTheme: Decorator = (Story, context) => {
  const selected: unknown = context.globals["theme"];
  const forceColorScheme = selected === "light" || selected === "dark" ? selected : undefined;

  return createElement(
    MantineProvider,
    {
      theme,
      cssVariablesResolver: resolveThemeVariables,
      defaultColorScheme: "auto",
      ...(forceColorScheme === undefined ? {} : { forceColorScheme }),
    },
    Story(),
  );
};

const preview: Preview = {
  decorators: [withTheme],
  globalTypes: {
    theme: {
      description: "Colour scheme of the page's tokens",
      toolbar: { dynamicTitle: true, icon: "paintbrush", items: [...THEMES], title: "Theme" },
    },
  },
  initialGlobals: { theme: "system" },
  parameters: {
    a11y: { test: "error" },
    controls: { expanded: true },
    layout: "padded",
  },
};

export default preview;
