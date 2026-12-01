import { createTerminalLink, type TerminalLink } from "./terminal-link.ts";

/** The terminal links of a page's runs, by run number: a link exists from the first thing its run writes or the first time the page shows it, and keeps everything its run wrote, so a session parked behind another shows its terminal as it is when it is shown again. */
export interface TerminalLinks {
  /** The link of run `run`, made on the first call. */
  readonly of: (run: number) => TerminalLink;
}

/** An empty set of links. */
export function createTerminalLinks(): TerminalLinks {
  const links = new Map<number, TerminalLink>();

  return {
    of: (run) => {
      const existing = links.get(run);
      if (existing !== undefined) return existing;
      const made = createTerminalLink();
      links.set(run, made);

      return made;
    },
  };
}
