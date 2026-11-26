import type { TerminalInput, TerminalSize } from "claude-runtime/host/protocol.ts";

/** The size of the page's terminal. */
export const TERMINAL_SIZE: TerminalSize = { cols: 100, rows: 30 };

/** One side's listener, and what arrived before it listened. */
export interface Channel<T> {
  readonly send: (value: T) => void;
  /** Hands `listener` everything sent so far and everything sent from now on; returns a function that stops. */
  readonly listen: (listener: (value: T) => void) => () => void;
}

/** A channel that keeps every value, so a listener that starts late, or starts again, sees the whole of it. */
function replayed<T>(): Channel<T> {
  const sent: T[] = [];
  const listeners = new Set<(value: T) => void>();

  return {
    send: (value) => {
      sent.push(value);
      for (const listener of listeners) listener(value);
    },
    listen: (listener) => {
      for (const value of sent) listener(value);
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** A channel that holds values only until its first listener, so a keystroke is never delivered twice. */
function queued<T>(): Channel<T> {
  const waiting: T[] = [];
  let current: ((value: T) => void) | undefined;

  return {
    send: (value) => {
      if (current === undefined) waiting.push(value);
      else current(value);
    },
    listen: (listener) => {
      current = listener;
      for (const value of waiting.splice(0)) listener(value);

      return () => {
        if (current === listener) current = undefined;
      };
    },
  };
}

/** A channel for what the page writes to a hosted run's standard input: held until the frame listens, each message delivered once. */
export function createInputChannel(): Channel<TerminalInput> {
  return queued<TerminalInput>();
}

/** What joins one interactive run's process to the terminal the page draws: the process's output one way, the person's keys the other. */
export interface TerminalLink {
  readonly output: Channel<Uint8Array>;
  readonly input: Channel<TerminalInput>;
}

/** A link for a new run. */
export function createTerminalLink(): TerminalLink {
  return { output: replayed<Uint8Array>(), input: queued<TerminalInput>() };
}
