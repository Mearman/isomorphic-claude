import type { Decorator, Preview } from "@storybook/react-vite";
import "../src/page/shell/layout.css.ts";
import "../src/page/tokens.css.ts";

/** The themes the toolbar offers: `system` follows the browser's colour scheme, as the page does. */
const THEMES = ["system", "light", "dark"] as const;

/** Sets the page's theme on the document, where its token variables live, and removes the override for `system`. */
const withTheme: Decorator = (Story, context) => {
  const theme: unknown = context.globals["theme"];
  const root = document.documentElement;
  if (theme === "light" || theme === "dark") root.dataset["theme"] = theme;
  else delete root.dataset["theme"];

  return Story();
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
