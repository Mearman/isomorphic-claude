/** The part of the `semver` package that the Bun shim uses; the package ships no types of its own. */
declare module "semver" {
  const semver: {
    /** Whether `version` satisfies the range `range`. */
    satisfies: (version: string, range: string) => boolean;
    /** Orders two versions: negative when `a` is lower, zero when equal, positive when higher. */
    compare: (a: string, b: string) => number;
  };
  export default semver;
}
