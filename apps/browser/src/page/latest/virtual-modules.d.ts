/** The pack of shim and package sources that `vite.config.ts` generates when the page is built, and the key of that build of the shims and the bundler. */
declare module "virtual:shim-pack" {
  const pack: unknown;
  export const shimKey: string;
  export default pack;
}
