/**
 * Where the `node-shims` package is on disk: the shim pack and the bundle read its `src/shims`, `src/bun` and `src/entry` directories and the npm packages it depends on, as files. Node-only: the page never imports this.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The directory of the `node-shims` package, resolved from this package's own dependency on it. */
export const NODE_SHIMS_ROOT = path.dirname(
  fileURLToPath(import.meta.resolve("node-shims/package.json")),
);
