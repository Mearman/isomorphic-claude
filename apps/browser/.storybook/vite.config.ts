import { defineConfig } from "vite";
import { vanillaExtractPlugins } from "../vanilla-extract.ts";

/** What the stories build with: the page's styling, without the runner frame or the page's entries. The framework adds the React plugin itself. */
export default defineConfig({ plugins: [...vanillaExtractPlugins()] });
