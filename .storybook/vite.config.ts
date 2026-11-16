import { vanillaExtractPlugin } from "@vanilla-extract/vite-plugin";
import { defineConfig } from "vite";

/** What the stories build with: the page's styling, without the runner frame or the page's entries. The framework adds the React plugin itself. */
export default defineConfig({ plugins: [vanillaExtractPlugin()] });
