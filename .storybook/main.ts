import type { StorybookConfig } from "@storybook/react-vite";

/** Storybook for the page's controls and chrome: every story sits beside the component it shows. */
const config: StorybookConfig = {
  addons: ["@storybook/addon-a11y"],
  // The root vite.config.ts serves the runner frame and builds two entries, neither of which a story needs, so Storybook reads its own.
  core: {
    builder: {
      name: "@storybook/builder-vite",
      options: { viteConfigPath: ".storybook/vite.config.ts" },
    },
  },
  framework: "@storybook/react-vite",
  stories: ["../src/page/**/*.stories.@(ts|tsx)"],
};

export default config;
