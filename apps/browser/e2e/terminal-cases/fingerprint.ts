import { isBackgroundFetch } from "../effect-cases/limit-fingerprint.ts";
import type { TerminalView } from "../terminal-run.ts";

/** Parts of a screen that differ between two identical runs: the time a turn took and ended, session identifiers, the bullet that blinks beside a running tool, the notice about an unrecognised model, trailing blanks and blank rows. */
const VOLATILE: readonly (readonly [pattern: RegExp, stand: string])[] = [
  [/✻ \S+ for [\dhms ]+ · done \d+:\d+ [AP]M/gu, "✻ <done>"],
  [/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu, "<uuid>"],
  // Read while the bullet is off, the line starts with a blank where a read a moment later finds the bullet.
  [/^[\u25cf\u23fa ] (?=Running\b)/gmu, "  "],
  // The notice that the mock's model is not a name the CLI knows is drawn when its model list arrives, which a screen read a moment earlier does not yet hold.
  [/^⚠ Model "[^"]*" isn't recognized[^\n]*\n(?:[ \t]+see https:\/\/[^\n]*\n)?/gmu, ""],
  [/[ \u00a0]+$/gmu, ""],
  // A list redrawn in place can leave a row of blanks where a longer one was, depending on when the screen is read.
  [/^\n+|\n(?=\n)/gu, ""],
];

/** A screen with every volatile part replaced. */
export function steadyScreen(screen: string): string {
  return VOLATILE.reduce((all, [pattern, stand]) => all.replace(pattern, stand), screen);
}

/** The escape character that starts every control sequence. */
export const ESC = String.fromCharCode(0x1b);

/** A mode set or reset, an operating-system command up to its number, or any other control sequence. */
const SEQUENCE = new RegExp(
  `${ESC}\\[\\?[\\d;]+[hl]|${ESC}\\]\\d+;|${ESC}\\[[\\d;]*[ -/]*[@-~]`,
  "gu",
);

/** The control sequences a terminal run wrote, by kind: a mode set or reset, an operating-system command by number, or an attribute, with cursor moves and positions folded into one kind each because their counts follow the screen's layout, and colours into their depth (256 or 24-bit) because the spinner's shimmer picks colours by time. */
export function sequenceKinds(tty: string): readonly string[] {
  const kinds = new Set(
    [...tty.matchAll(SEQUENCE)].map(([sequence]) =>
      sequence
        .replace(ESC, "ESC")
        .replace(/^ESC\[\d+;\d+H$/u, "ESC[r;cH")
        .replace(/^ESC\[\d*([ABCDEFGJKST@LMPX])$/u, "ESC[n$1")
        .replace(/^ESC\[([34]8);([25]);[\d;]+m$/u, "ESC[$1;$2m"),
    ),
  );

  return [...kinds].sort();
}

/** Everything an interactive run shows that a setting could change, as named texts: the status, each screen read, the kinds of control sequence written and the requests made. */
export function terminalFingerprint(
  view: Readonly<TerminalView>,
): Readonly<Record<string, string>> {
  const parts: readonly (readonly [string, string])[] = [
    ["status", view.status],
    ...Object.entries(view.screens).map(
      ([name, screen]) => [`screen ${name}`, steadyScreen(screen)] as const,
    ),
    ["control sequences", sequenceKinds(view.tty).join(" ")],
    [
      "requests",
      view.requests
        .filter(({ url }) => !isBackgroundFetch(url))
        .map(({ method, url }) => `${method} ${url}`)
        .join(", "),
    ],
  ];

  return Object.fromEntries(parts);
}
