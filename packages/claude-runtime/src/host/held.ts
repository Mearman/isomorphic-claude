/**
 * The credentials the CLI writes for itself, which the page holds in its memory and never stores: the credentials file Claude Code writes in its configuration directory on Linux when `claude auth login` completes (and rewrites when it refreshes the token), with any file beside it whose name starts with that name, which is where a write in progress or a copy of it would go; and the credentials directory of the Anthropic configuration directory, where a profile's token is cached once Claude Code has exchanged or refreshed it. A run is given these files in memory only, so they reach neither the session's IndexedDB store nor a sandbox agent's disk, and the run hands them back when it ends, so the next run is signed in as this one left it. A reload of the page drops them.
 *
 * Each held file is named by its location's id and its name there (`claude/.credentials.json`), never by its path, so it lands in the right place on a machine whose home is elsewhere.
 */

/** The name Claude Code gives its credentials file in its configuration directory. */
export const HELD_NAME = ".credentials.json";

/** The variables that move a held location: the CLI's configuration directory and the Anthropic one. */
export const HELD_VARIABLES = ["CLAUDE_CONFIG_DIR", "ANTHROPIC_CONFIG_DIR"] as const;

/** A directory whose credentials the page holds, and which of its files those are. */
export interface HeldLocation {
  /** What a held file of this location is named under, before its own name. */
  readonly id: string;
  /** The directory, an absolute path on the run's machine. */
  readonly dir: string;
  /** Whether a file of this name directly in `dir` is held. */
  readonly holds: (name: string) => boolean;
}

/** `path` without a trailing slash, except the root. */
function trimmed(path: string): string {
  return path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
}

/** The value of a variable that names a directory, or undefined when it is unset or empty. */
function named(env: Readonly<Record<string, string>>, name: string): string | undefined {
  const value = env[name];

  return value === undefined || value === "" ? undefined : trimmed(value);
}

/**
 * The locations whose credentials the page holds, on a machine whose home is `homedir`: the CLI's configuration directory (`CLAUDE_CONFIG_DIR`, else `.claude` in the home) for its credentials file, and the credentials directory of the Anthropic configuration directory (`ANTHROPIC_CONFIG_DIR`, else `.config/anthropic` in the home) for every file in it.
 * @param env - The run's variables; only `HELD_VARIABLES` are read.
 * @param homedir - The home of the machine the run's files are on.
 */
export function heldLocations(
  env: Readonly<Record<string, string>>,
  homedir: string,
): readonly HeldLocation[] {
  const home = trimmed(homedir);

  return [
    {
      id: "claude",
      dir: named(env, "CLAUDE_CONFIG_DIR") ?? `${home}/.claude`,
      holds: (name) => name.startsWith(HELD_NAME),
    },
    {
      id: "anthropic",
      dir: `${named(env, "ANTHROPIC_CONFIG_DIR") ?? `${home}/.config/anthropic`}/credentials`,
      holds: (name) => name !== "",
    },
  ];
}

/** The variables of `env` that move a held location, for a thread that works the locations out on the machine. */
export function heldEnv(env: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(
    HELD_VARIABLES.flatMap((name) => {
      const value = env[name];

      return value === undefined ? [] : [[name, value]];
    }),
  );
}

/** The location that holds `path`, and the file's held name, or undefined for a path no location holds. */
export function heldAt(
  path: string,
  locations: readonly HeldLocation[],
): { readonly location: HeldLocation; readonly key: string } | undefined {
  const cut = path.lastIndexOf("/");
  const dir = path.slice(0, cut);
  const name = path.slice(cut + 1);
  const location = locations.find((each) => each.dir === dir && each.holds(name));

  return location === undefined ? undefined : { location, key: `${location.id}/${name}` };
}

/** The path a held file of `key` has among `locations`, or undefined when no location has its id or holds its name. */
export function heldPath(key: string, locations: readonly HeldLocation[]): string | undefined {
  const cut = key.indexOf("/");
  const id = key.slice(0, cut);
  const name = key.slice(cut + 1);
  const location = locations.find((each) => each.id === id);

  return cut === -1 || name.includes("/") || location?.holds(name) !== true
    ? undefined
    : `${location.dir}/${name}`;
}
