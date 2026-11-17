/**
 * What the audit of the calls a CLI session makes accepts that the shims do not fully provide. Both lists are data to be shortened as the shims improve; an entry that a session no longer needs is reported, so the lists cannot grow stale.
 */

/** Members of a shimmed module that no provider can offer, by `module.member`, each with the reason. A call to one is a stated limit, not a gap. */
export const UNSUPPORTED: Readonly<Record<string, string>> = {};

/** Members of a shimmed module that it lacks and the CLI uses, by `module.member`, each with what tracks it. A use of one is a known gap and not a new one. */
export const KNOWN_MISSING: Readonly<Record<string, string>> = {
  "fs/promises.link": "ExaDev/browser-claude-code#58",
  "fs/promises.lutimes": "ExaDev/browser-claude-code#58",
  "fs/promises.opendir": "ExaDev/browser-claude-code#58",
  "fs/promises.statfs": "ExaDev/browser-claude-code#58",
};

/** Members that exist but do nothing yet, by `module.member`, each with what tracks it. A call to one is known and not a new gap. */
export const KNOWN_INERT: Readonly<Record<string, string>> = {
  "fs.watch": "ExaDev/browser-claude-code#50",
  "fs.watchFile": "ExaDev/browser-claude-code#50",
  "fs.unwatchFile": "ExaDev/browser-claude-code#50",
};
