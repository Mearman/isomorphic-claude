/**
 * Facts about the Claude Code bundle on which the recorded reason of some unsupported names rests: where the CLI reads a variable and what it does with the value. The bundle-facts script checks each against the bundle built from the pinned release, and a fact that no longer holds fails, which is when its names need examining again.
 *
 * A check reports only whether the fact held and, when it did not, which part of it was missing: never any text of the bundle, which the repository's terms keep on the runner.
 */
export interface BundleFact {
  /** The fact, as the assertion's name. */
  readonly title: string;
  /** The manifest names whose reason rests on it. */
  readonly names: readonly string[];
  /** Undefined when the fact holds in `bundle`; otherwise what was missing or found, in words of this file and the names alone. */
  readonly holds: (bundle: string) => string | undefined;
}

/** `text` with every character a regular expression treats specially escaped. */
function literal(text: string): string {
  return text.replace(/[$()*+.?[\\\]^{|}]/gu, "\\$&");
}

/** A whole word `name`: not part of a longer identifier or variable name. */
function word(name: string): RegExp {
  return new RegExp(`(?<![\\w$])${literal(name)}(?![\\w$])`, "gu");
}

/** A number as minified code writes it, such as `6e4` or `300000`, or undefined for anything else. */
function numberOf(text: string): number | undefined {
  const value = Number(text);

  return Number.isFinite(value) ? value : undefined;
}

/**
 * Whether every occurrence of `name` in the bundle is an element of a list of quoted names, as in the CLI's list of the variables it knows: a read of the variable (`env.NAME`, `env["NAME"]`, an accessor `NAME: () => x`) is any other occurrence. A name that does not occur at all is read nowhere either.
 */
export function onlyListed(bundle: string, name: string): boolean {
  const quoted = `"${name}"`;

  return [...bundle.matchAll(word(name))].every(({ index }) => {
    const start = index - 1;
    if (bundle.slice(start, start + quoted.length) !== quoted) return false;
    const before = bundle.slice(Math.max(0, start - 3), start);
    const after = bundle.slice(start + quoted.length, start + quoted.length + 3);

    return before === '", ' || after === ', "';
  });
}

/** The smallest value the CLI's settings schema accepts for `name`, from its accessor `NAME: () => id` and the definition `id = x.int({ min: N ...`, or undefined when either is missing. */
export function schemaMinimum(bundle: string, name: string): number | undefined {
  const accessor = new RegExp(`(?<![\\w$])${literal(name)}: \\(\\) => ([\\w$]+)`, "u").exec(
    bundle,
  )?.[1];
  if (accessor === undefined) return undefined;
  const minimum = new RegExp(
    `(?<![\\w$.])${literal(accessor)} = [\\w$]+\\.int\\(\\{ min: ([\\d.e]+)`,
    "u",
  ).exec(bundle)?.[1];

  return minimum === undefined ? undefined : numberOf(minimum);
}

/** The value a constant `name` is assigned, such as `kTs = 3e5`, or undefined when it is not a number. */
function constant(bundle: string, name: string): number | undefined {
  const value = new RegExp(`(?<![\\w$.])${literal(name)} = ([\\d.e]+)[;,]`, "u").exec(bundle)?.[1];

  return value === undefined ? undefined : numberOf(value);
}

/** The floor a function `name` of one argument puts under it: `return Math.max(x ?? 0, N)` raises a smaller value to N, and `return x !== void 0 && x > K ? ... : void 0` drops a value of K or less. Undefined for any other body. */
function floorOf(bundle: string, name: string): number | undefined {
  const body = new RegExp(
    `function ${literal(name)}\\(([\\w$]+)\\) \\{\\s*return (?:Math\\.max\\(\\1 \\?\\? 0, ([\\d.e]+)\\)|\\1 !== void 0 && \\1 > ([\\w$.]+) \\?)`,
    "u",
  ).exec(bundle);
  if (body?.[2] !== undefined) return numberOf(body[2]);
  if (body?.[3] === undefined) return undefined;

  return numberOf(body[3]) ?? constant(bundle, body[3]);
}

/**
 * The floors the CLI puts under the value of `name` where it reads it: the function whose body starts by reading `name` from the settings, and the floor of every function its result is passed to (undefined for one whose body is not a floor). Empty when no such reader exists.
 */
export function readFloors(bundle: string, name: string): readonly (number | undefined)[] {
  const reader = new RegExp(
    `function ([\\w$]+)\\(\\) \\{\\s*let [\\w$]+ = [\\w$]+\\.${literal(name)};`,
    "u",
  ).exec(bundle)?.[1];
  if (reader === undefined) return [];
  const wrappers = new Set(
    [...bundle.matchAll(new RegExp(`([\\w$]+)\\(${literal(reader)}\\(\\)\\)`, "gu"))].map(
      (match) => match[1] ?? "",
    ),
  );

  return [...wrappers].map((wrapper) => floorOf(bundle, wrapper));
}

/** How many times the bundle reads `name` as a property (`.NAME` or `["NAME"]`), and how many of those reads are followed within `window` characters by `marker`. */
export function readsNear(
  bundle: string,
  name: string,
  marker: string,
  window: number,
): Readonly<{ reads: number; near: number }> {
  const reads = [
    ...bundle.matchAll(new RegExp(`\\.${literal(name)}(?![\\w$])|\\["${literal(name)}"\\]`, "gu")),
  ];

  return {
    reads: reads.length,
    near: reads.filter(({ index }) => bundle.slice(index, index + window).includes(marker)).length,
  };
}

/** The delays the CLI gives `autoBackgroundMs` where `name` arms it, as numbers. */
export function autoBackgroundDelays(bundle: string, name: string): readonly number[] {
  return [
    ...bundle.matchAll(
      new RegExp(
        `autoBackgroundMs: [^;]{0,200}?\\.${literal(name)}(?![\\w$])[^;]{0,200}?\\) \\? ([\\d.e]+) :`,
        "gu",
      ),
    ),
  ].flatMap((match) => {
    const value = numberOf(match[1] ?? "");

    return value === undefined ? [] : [value];
  });
}

/** How far before the error tracker's exports its module assigns the address it posts reports to. */
const ERROR_TRACKER_WINDOW = 2000;

/**
 * The hosts of the addresses the module of the CLI's error tracker assigns, read from the quoted `https://` addresses in the `ERROR_TRACKER_WINDOW` characters before its `enqueueErrorLog` export, in order; undefined when there is no such export.
 */
export function errorTrackerHosts(bundle: string): readonly string[] | undefined {
  const at = bundle.indexOf("enqueueErrorLog: () =>");
  if (at === -1) return undefined;

  return [
    ...bundle
      .slice(Math.max(0, at - ERROR_TRACKER_WINDOW), at)
      .matchAll(/"https:\/\/([^/"]+)[^"]*"/gu),
  ].map((match) => match[1] ?? "");
}

/** The one host family the error tracker posts to: Datadog's log intake, a third-party service the page server does not relay to. */
const DATADOG = /(^|[.-])datadoghq\.com$/u;

/** The names the CLI lists as known and reads nowhere: removed upstream and documented as no-ops. */
const UNREAD = [
  "CLAUDE_CODE_AUTO_BACKGROUND_WORKER_CHECKIN_SECONDS",
  "CLAUDE_CODE_CONNECT_TIMEOUT_MS",
  "CLAUDE_CODE_ENABLE_OPUS_4_7_FAST_MODE",
  "CLAUDE_CODE_MAX_SUBAGENTS_PER_SESSION",
  "CLAUDE_CODE_OPUS_4_6_FAST_MODE_OVERRIDE",
  "CLAUDE_SUBAGENT_BG_SHELL_MAX_MS",
  "TASK_MAX_OUTPUT_LENGTH",
] as const;

/** 32 seconds, the shortest ceiling the overloaded retry delay accepts. */
const OVERLOADED_CEILING_MS = 32_000;
/** One real minute, the shortest wait the usage-limit recheck accepts. */
const MINUTE_MS = 60_000;
/** Five minutes, the floor the CLI puts under an idle timeout it reads from the variable. */
const FIVE_MINUTES_MS = 300_000;
/** Two minutes, the wait before the CLI moves a running task to the background. */
const TWO_MINUTES_MS = 120_000;
/** How far after a read of the client secret the prompt's message is looked for. */
const PROMPT_WINDOW = 200;

/** The bundle facts the bundle-facts script checks. */
export const BUNDLE_FACTS: readonly BundleFact[] = [
  {
    title: "the error tracker posts its reports to Datadog's log intake alone",
    names: ["DISABLE_ERROR_REPORTING"],
    holds: (bundle: string): string | undefined => {
      const hosts = errorTrackerHosts(bundle);
      if (hosts === undefined) return "no enqueueErrorLog export";

      return hosts.length > 0 && hosts.every((host) => DATADOG.test(host))
        ? undefined
        : `${String(hosts.length)} addresses, ${String(hosts.filter((host) => !DATADOG.test(host)).length)} not Datadog's`;
    },
  },
  {
    title: "the CLI reads the removed names nowhere: they occur only in its lists of known names",
    names: UNREAD,
    holds: (bundle: string): string | undefined => {
      const read = UNREAD.filter((name) => !onlyListed(bundle, name));

      return read.length === 0 ? undefined : `read outside a list of names: ${read.join(", ")}`;
    },
  },
  {
    title: "the usage-limit recheck accepts no value below one minute",
    names: ["CLAUDE_CODE_RETRY_WATCHDOG_USAGE_LIMIT_RECHECK_MS"],
    holds: (bundle: string): string | undefined => {
      const minimum = schemaMinimum(bundle, "CLAUDE_CODE_RETRY_WATCHDOG_USAGE_LIMIT_RECHECK_MS");

      return minimum !== undefined && minimum >= MINUTE_MS
        ? undefined
        : `smallest accepted value ${String(minimum)}`;
    },
  },
  {
    title: "the overloaded retry ceiling accepts no value below 32 seconds",
    names: ["CLAUDE_CODE_OVERLOADED_RETRY_MAX_DELAY_MS"],
    holds: (bundle: string): string | undefined => {
      const minimum = schemaMinimum(bundle, "CLAUDE_CODE_OVERLOADED_RETRY_MAX_DELAY_MS");

      return minimum !== undefined && minimum >= OVERLOADED_CEILING_MS
        ? undefined
        : `smallest accepted value ${String(minimum)}`;
    },
  },
  {
    title: "a stream idle timeout below five minutes changes nothing where the CLI uses it",
    names: ["CLAUDE_STREAM_IDLE_TIMEOUT_MS"],
    holds: (bundle: string): string | undefined => {
      const floors = readFloors(bundle, "CLAUDE_STREAM_IDLE_TIMEOUT_MS");

      return floors.length > 0 &&
        floors.every((floor) => floor !== undefined && floor >= FIVE_MINUTES_MS)
        ? undefined
        : `floors ${floors.map(String).join(", ") || "none found"}`;
    },
  },
  {
    title: "the CLI reads the MCP client secret only where it would prompt for one",
    names: ["MCP_CLIENT_SECRET"],
    holds: (bundle: string): string | undefined => {
      const { reads, near } = readsNear(
        bundle,
        "MCP_CLIENT_SECRET",
        "No TTY available to prompt for client secret",
        PROMPT_WINDOW,
      );

      return reads > 0 && near === reads
        ? undefined
        : `${String(near)} of ${String(reads)} reads are at the prompt`;
    },
  },
  {
    title: "a task moves to the background only after two minutes",
    names: ["CLAUDE_AUTO_BACKGROUND_TASKS"],
    holds: (bundle: string): string | undefined => {
      const delays = autoBackgroundDelays(bundle, "CLAUDE_AUTO_BACKGROUND_TASKS");

      return delays.length > 0 && delays.every((delay) => delay >= TWO_MINUTES_MS)
        ? undefined
        : `delays ${delays.join(", ") || "none found"}`;
    },
  },
];
