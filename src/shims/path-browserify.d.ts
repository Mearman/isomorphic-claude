declare module "path-browserify" {
  import type { posix } from "node:path";

  /** The POSIX path functions, with the same surface as Node's `path.posix`. */
  const path: typeof posix;
  export default path;
}
