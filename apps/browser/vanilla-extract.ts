import { vanillaExtractPlugin } from "@vanilla-extract/vite-plugin";
import type { Plugin, PluginOption } from "vite";

/** Name of the plugin forwarded into `@vanilla-extract/compiler`'s internal Vite server. */
const EXTERNALIZE_DEPS_PLUGIN = "vanilla-extract-externalize-node-modules";
/** Name of the plugin `@vanilla-extract/compiler` registers on its internal Vite server. */
const COMPILER_TRANSFORM_PLUGIN = "vanilla-extract-transform";
/** Plugins allowed into `@vanilla-extract/compiler`'s internal Vite server. */
const COMPATIBLE_PLUGINS = new Set(["vite-tsconfig-paths", EXTERNALIZE_DEPS_PLUGIN]);

/**
 * Restores `vite-node`'s default externalisation inside `@vanilla-extract/compiler`'s child Vite server.
 *
 * `@vanilla-extract/compiler` hardcodes `ssr.noExternal: true`, forcing `vite-node` to transform every ESM dependency of a `.css.ts` module (over 1,200 files when `@mantine/vanilla-extract` imports `@mantine/core`). Clearing `ssr.noExternal` in that child compiler lets Node load valid `.mjs` packages natively while `vite-node`'s `defaultInline` still transforms `.ts` and `.css.ts` modules.
 */
function externalizeNodeModulesInVanillaExtract(): Plugin {
  return {
    name: EXTERNALIZE_DEPS_PLUGIN,
    configResolved(resolved) {
      if (!resolved.plugins.some((plugin) => plugin.name === COMPILER_TRANSFORM_PLUGIN)) return;
      Reflect.set(resolved.ssr, "noExternal", []);
    },
  };
}

/**
 * Returns the Vite plugins for `.css.ts` compilation with `@mantine/vanilla-extract` across dev, build, Storybook, and Vitest.
 */
export function vanillaExtractPlugins(): PluginOption[] {
  return [
    externalizeNodeModulesInVanillaExtract(),
    vanillaExtractPlugin({
      unstable_pluginFilter: ({ name }) => COMPATIBLE_PLUGINS.has(name),
    }),
  ];
}
