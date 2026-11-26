/** The npm `util` polyfill ships no typings; it implements a subset of Node's `util`, so Node's typings describe it. */
declare module "util/util.js" {
  import type * as nodeUtil from "node:util";

  const polyfill: typeof nodeUtil;
  export default polyfill;
}
