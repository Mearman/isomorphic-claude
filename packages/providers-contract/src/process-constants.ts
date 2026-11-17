/**
 * What the process operations name that a schema is not needed for: the signals a process can be sent and how much unread output a provider keeps. This module has no dependencies, so the shims and the in-memory provider that import it add nothing to the CLI bundle (`operations.ts` carries Zod).
 */

/** The signals a process can be sent, by name: the portable ones, which mean the same on every host. */
export const SIGNAL_NAMES = [
  "SIGHUP",
  "SIGINT",
  "SIGQUIT",
  "SIGKILL",
  "SIGTERM",
  "SIGSTOP",
  "SIGCONT",
  "SIGUSR1",
  "SIGUSR2",
] as const;

/** One of the names in `SIGNAL_NAMES`. */
export type SignalName = (typeof SIGNAL_NAMES)[number];

const BYTES_PER_KIBIBYTE = 1024;
const RETAINED_MEBIBYTES = 16;
/** The most unread output of one channel a provider keeps for a process. A process that writes faster than its reader reads loses the oldest unread bytes, and `read` reports how many. */
export const RETAINED_OUTPUT_BYTES = RETAINED_MEBIBYTES * BYTES_PER_KIBIBYTE * BYTES_PER_KIBIBYTE;
