/**
 * Node's `tty` for the browser: a descriptor is a terminal only in a terminal session (`__PROCESS_INIT.tty`).
 */
/** The descriptors of standard input, output and error. */
const STDIN = 0;
const STDOUT = 1;
const STDERR = 2;

const init = globalThis.__PROCESS_INIT ?? {};

/** Whether `fd` is a standard stream of a terminal session. */
export const isatty = (fd: number): boolean =>
  Boolean(init.tty) && (fd === STDIN || fd === STDOUT || fd === STDERR);

/** Placeholder for Node's terminal input class: code only checks for its existence. */
export class ReadStream {
  readonly isTTY = true;
}

/** Placeholder for Node's terminal output class: code only checks for its existence. */
export class WriteStream {
  readonly isTTY = true;
}

export default { isatty, ReadStream, WriteStream };
