/**
 * The contract over any duplex byte stream: one JSON message per line in each direction. A process's standard input and output, an ssh session, a vsock or a pipe carry it unchanged, so a provider on the other side of any of them needs no transport of its own. The link is trusted: there is no token, because whoever can open the stream already has the machine it leads to.
 */
import { providerError } from "providers-contract/errors.ts";
import { dispatch } from "providers-contract/protocol.ts";
import type { AsyncProvider } from "providers-contract/provider.ts";
import type { Transport } from "./transport.ts";

/** What of a readable stream this module uses. */
export interface LineSource {
  on: ((event: "data", listener: (chunk: Uint8Array | string) => void) => unknown) &
    ((event: "end" | "close", listener: () => void) => unknown);
}

/** What of a writable stream this module uses. */
export interface LineSink {
  write: (text: string) => unknown;
}

/** A function called once per line of text received. */
type LineHandler = (line: string) => void;

/** Splits what arrives into lines and hands each to `handle`. */
function lineReader(source: Readonly<LineSource>, handle: LineHandler, ended: () => void): void {
  const decoder = new TextDecoder();
  let buffered = "";
  source.on("data", (chunk) => {
    buffered += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    for (let newline = buffered.indexOf("\n"); newline >= 0; newline = buffered.indexOf("\n")) {
      const line = buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      if (line !== "") handle(line);
    }
  });
  source.on("end", ended);
  source.on("close", ended);
}

/** The id of a response message, when it is one. */
function idOf(message: unknown): number | undefined {
  if (typeof message !== "object" || message === null) return undefined;
  const id: unknown = Reflect.get(message, "id");

  return typeof id === "number" ? id : undefined;
}

/** The client end: a transport over `input` (what the provider sends) and `output` (what it is sent). Requests still waiting when `input` ends reject with `EIO`. */
export function connectStream(input: Readonly<LineSource>, output: Readonly<LineSink>): Transport {
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  let over = false;
  lineReader(
    input,
    (line) => {
      const message: unknown = JSON.parse(line);
      const id = idOf(message);
      const waiting = id === undefined ? undefined : pending.get(id);
      if (id === undefined || waiting === undefined) return;
      pending.delete(id);
      waiting.resolve(message);
    },
    () => {
      over = true;
      for (const waiting of pending.values()) waiting.reject(providerError("EIO", "connect"));
      pending.clear();
    },
  );

  return {
    send: async (request) =>
      new Promise<unknown>((resolve, reject) => {
        if (over) {
          reject(providerError("EIO", "connect"));

          return;
        }
        pending.set(request.id, { resolve, reject });
        output.write(`${JSON.stringify(request)}\n`);
      }),
    close: () => {
      over = true;
    },
  };
}

/** What `serveStream` is configured with. */
export interface ServeStreamOptions {
  /** Called once when `input` ends. A provider that holds state for its client lets go of it here. */
  onClientClose?: () => void;
}

/** The server end: answers each line of `input` on `output` with `provider`. */
export function serveStream(
  provider: AsyncProvider,
  input: Readonly<LineSource>,
  output: Readonly<LineSink>,
  options: Readonly<ServeStreamOptions> = {},
): void {
  let closed = false;
  lineReader(
    input,
    (line) => {
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      void dispatch(provider, message).then((reply) => {
        output.write(`${JSON.stringify(reply)}\n`);
      });
    },
    () => {
      if (closed) return;
      closed = true;
      options.onClientClose?.();
    },
  );
}
