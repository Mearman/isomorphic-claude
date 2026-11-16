/**
 * Derives the callback and promise forms of the synchronous `fs` functions.
 */

/** A Node-style completion callback: the error, or null and the value. */
export type Callback<R> = (error: Error | null, value?: R) => void;

/** The leading required arguments of an argument list. */
type RequiredPrefix<A extends readonly unknown[]> = [] extends A
  ? []
  : A extends readonly [infer Head, ...infer Tail]
    ? [Head, ...RequiredPrefix<Tail>]
    : [];

/** The arguments of a callback form: the function's own arguments (the optional ones may be omitted), then the callback. */
export type CallbackArgs<A extends readonly unknown[], R> =
  [...Required<A>, Callback<R>] | [...RequiredPrefix<A>, Callback<R>];

/** Converts an error of unknown kind into an `Error` for a callback. */
export function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/** The completion callback at the end of an argument list, and the arguments before it. Throws a TypeError, as Node does, when the last argument is not a function. */
export function splitCallback(
  args: readonly unknown[],
  name: string,
): { done: (...results: readonly unknown[]) => void; rest: readonly unknown[] } {
  const done = args.at(-1);
  if (typeof done !== "function") {
    throw new TypeError(
      `The "callback" argument must be of type function in ${name}. Received ${typeof done}`,
    );
  }

  return {
    done: (...results) => {
      Reflect.apply(done, undefined, results);
    },
    rest: args.slice(0, -1),
  };
}

/** Runs `work` now and delivers its result or error to `done` on the next tick, as Node's callback forms do. */
export function settleLater(
  work: () => unknown,
  done: (...results: readonly unknown[]) => void,
  extra: readonly unknown[] = [],
): void {
  let result: unknown;
  let failure: Error | null = null;
  try {
    result = work();
  } catch (error) {
    failure = asError(error);
  }
  globalThis.process.nextTick(() => {
    if (failure) done(failure);
    else done(null, result, ...extra);
  });
}

/** Derives the callback form of a synchronous function: it runs the function now and calls back on the next tick, with the result or the error. */
export function callbackForm<A extends readonly unknown[], R>(
  fn: (...args: A) => R,
): (...args: CallbackArgs<A, R>) => void;
export function callbackForm(
  fn: (...args: readonly never[]) => unknown,
): (...args: readonly unknown[]) => void {
  return (...args) => {
    const { done, rest } = splitCallback(args, fn.name);
    settleLater(() => Reflect.apply(fn, undefined, rest), done);
  };
}

/** Derives the promise form of a synchronous function. */
export function promiseForm<A extends readonly unknown[], R>(
  fn: (...args: A) => R,
): (...args: A) => Promise<R>;
export function promiseForm(
  fn: (...args: readonly never[]) => unknown,
): (...args: readonly unknown[]) => Promise<unknown> {
  return async (...args) =>
    new Promise((resolve, reject) => {
      try {
        resolve(Reflect.apply(fn, undefined, args));
      } catch (error) {
        reject(asError(error));
      }
    });
}
