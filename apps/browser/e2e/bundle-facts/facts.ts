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

/** How far after a read of the client secret the prompt's message is looked for. */
const PROMPT_WINDOW = 200;

/** How far after a read of the feedback-drafting variable the flag that grants the feature is looked for. */
const GRANT_WINDOW = 300;

/** The bundle facts the bundle-facts script checks. */
export const BUNDLE_FACTS: readonly BundleFact[] = [
  {
    title: "the CLI reads the removed names nowhere: they occur only in its lists of known names",
    names: UNREAD,
    holds: (bundle: string): string | undefined => {
      const read = UNREAD.filter((name) => !onlyListed(bundle, name));

      return read.length === 0 ? undefined : `read outside a list of names: ${read.join(", ")}`;
    },
  },
  {
    title:
      "the CLI offers drafted feedback only where a flag Anthropic serves grants it, which is off by default",
    names: ["CLAUDE_CODE_SEND_FEEDBACK"],
    holds: (bundle: string): string | undefined => {
      const { reads, near } = readsNear(
        bundle,
        "CLAUDE_CODE_SEND_FEEDBACK",
        "tengu_juniper_relay",
        GRANT_WINDOW,
      );
      if (reads === 0 || near !== reads) {
        return `${String(near)} of ${String(reads)} reads are at the flag`;
      }

      return /["']tengu_juniper_relay["']\s*,\s*(?:false|!1)/u.test(bundle)
        ? undefined
        : "the flag is no longer off by default";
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
];
