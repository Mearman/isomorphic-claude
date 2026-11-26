/**
 * The bridge that makes a port the CLI listens on in the page (see `loopback.ts` in the shims) a real port on the page server's machine, so what a browser or a program there sends to `localhost:<port>` reaches the CLI: an OAuth sign-in's redirect to its callback above all. The runner opens a WebSocket to `/loopback/<port>` on the page's origin when the CLI starts listening on that port and closes it when the CLI stops; the server listens on that port of `127.0.0.1` for as long as the WebSocket is open, and carries every connection it accepts over it, as these messages.
 */
import { z } from "zod";

/** The path under the page's origin at which the server takes a bridge's WebSocket. */
export const LOOPBACK_PREFIX = "/loopback";

/** The bytes of a message, as base64, since the messages are text. */
const data = z.string();

/** A message of the bridge: from the server, a connection it accepted (`open`); either way, bytes on a connection (`data`) and its end (`end`), each connection named by the server's `id`. */
export const bridgeMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("open"), id: z.number().int().nonnegative() }),
  z.object({ type: z.literal("data"), id: z.number().int().nonnegative(), data }),
  z.object({ type: z.literal("end"), id: z.number().int().nonnegative() }),
]);

/** A message of the bridge. */
export type BridgeMessage = z.infer<typeof bridgeMessageSchema>;

/** The close code with which the server says it could not listen on the port, its reason saying why. */
export const CLOSE_NOT_LISTENING = 4001;

/** The WebSocket address of the bridge for a page at `origin`. */
export function bridgeBase(origin: string): string {
  const url = new URL(LOOPBACK_PREFIX, origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";

  return url.href;
}

/** Bytes as the base64 a message carries. */
export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);

  return btoa(binary);
}

/** The bytes a message's base64 carries. */
export function fromBase64(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
}
