/**
 * The CLI's own sign-in, which the page holds in its memory and never stores: the credentials file Claude Code writes in its configuration directory on Linux when `claude auth login` completes (and rewrites when it refreshes the token), together with any file whose name starts with that name there, which is where a write in progress or a copy of it would go. A run is given these files in memory only, so they reach neither the session's IndexedDB store nor a sandbox agent's disk, and the run hands them back when it ends, so the next run is signed in as this one left it. A reload of the page drops them.
 */

/** The name Claude Code gives its credentials file in its configuration directory. */
export const HELD_NAME = ".credentials.json";

/**
 * The CLI's configuration directory: the run's `CLAUDE_CONFIG_DIR` when it sets one, else `.claude` in the home.
 * @param named - The run's `CLAUDE_CONFIG_DIR`, or undefined when it sets none.
 * @param homedir - The home of the machine the run's files are on.
 */
export function configDirOf(named: string | undefined, homedir: string): string {
  const dir = named === undefined || named === "" ? `${homedir}/.claude` : named;

  return dir.length > 1 && dir.endsWith("/") ? dir.slice(0, -1) : dir;
}

/** Whether `path` is one the page holds: a file directly in `configDir` whose name starts with the credentials file's. */
export function isHeldPath(path: string, configDir: string): boolean {
  const cut = path.lastIndexOf("/");

  return path.slice(0, cut) === configDir && path.slice(cut + 1).startsWith(HELD_NAME);
}
