declare module "path-browserify" {
  /** The POSIX path functions, with the same surface as Node's `path.posix`. */
  const path: typeof import("node:path").posix;
  export default path;
}
