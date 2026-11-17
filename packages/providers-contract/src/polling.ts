/**
 * Following a process that runs on its own: reads that never wait have to be repeated until what the caller looks for has happened. Used by the conformance suite and the tests of providers; a shim or an application polls on its own timers.
 */

const DEFAULT_ATTEMPTS = 3000;
const DEFAULT_DELAY_MS = 10;

/** Resolves after `delayMs`. */
export async function pause(delayMs: number = DEFAULT_DELAY_MS): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, delayMs);
  });
}

/**
 * Calls `read` until `done` holds for what it returns, pausing between calls, and returns that value. The attempts are counted, not timed: a caller that waits for something that never happens gets the last value back, and its own assertion fails on it.
 */
export async function pollUntil<T>(
  read: () => Promise<T> | T,
  done: (value: T) => boolean,
  options: Readonly<{ attempts?: number; delayMs?: number }> = {},
): Promise<T> {
  const { attempts = DEFAULT_ATTEMPTS, delayMs = DEFAULT_DELAY_MS } = options;
  const value = await read();
  if (done(value) || attempts <= 1) return value;
  await pause(delayMs);

  return pollUntil(read, done, { attempts: attempts - 1, delayMs });
}
