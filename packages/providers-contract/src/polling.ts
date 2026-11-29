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

/**
 * Like `pollUntil`, for reads that carry state from one call to the next (a cursor, what has arrived so far): `read` receives the state its previous call returned and returns the value with the next state, and `done` judges both. Returns the last value and state, with the attempts counted as in `pollUntil`.
 */
export async function pollWith<T, S>(
  read: (state: S) => Promise<Readonly<{ value: T; state: S }>>,
  done: (value: T, state: S) => boolean,
  initial: S,
  options: Readonly<{ attempts?: number; delayMs?: number }> = {},
): Promise<{ value: T; state: S }> {
  const { attempts = DEFAULT_ATTEMPTS, delayMs = DEFAULT_DELAY_MS } = options;
  const { value, state } = await read(initial);
  if (done(value, state) || attempts <= 1) return { value, state };
  await pause(delayMs);

  return pollWith(read, done, state, { attempts: attempts - 1, delayMs });
}
