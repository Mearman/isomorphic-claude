/**
 * Which machine a run's tools work on: the in-memory one inside the page, or a sandbox agent (`apps/sandbox-agent`) on this machine, reached through the page server's loopback relay. The agent's token is held like the credential: in page memory only, never stored, logged or put in an address.
 */
import { MAX_PORT, MIN_PORT } from "./scenario.ts";
import type { RemoteMachine } from "./protocol.ts";

/** The path under the page's origin that the server relays, as a WebSocket, to a sandbox agent on a loopback port. */
export const AGENT_PREFIX = "/agent";

/** What a run's machine can be. */
export type MachineKind = "memory" | "remote";

/** The machine as typed: its kind, and for a sandbox agent its port and token. Held in page memory only and never part of a saved session. */
export interface MachineChoice {
  readonly kind: MachineKind;
  /** The loopback port the sandbox agent listens on, as typed. */
  readonly port: string;
  /** The agent's token, as typed. */
  readonly token: string;
}

/** The machine of a page nobody has chosen one on: the in-memory one. */
export const memoryMachine: MachineChoice = { kind: "memory", port: "", token: "" };

/**
 * The machine a run uses, from the typed choice and the page's origin.
 * @returns `undefined` for the in-memory machine, the sandbox agent to connect to, or the sentence to show when the port is not a whole number from 1024 to 65535 or the token is empty.
 */
export function machineOf(
  choice: MachineChoice,
  origin: string,
): RemoteMachine | undefined | string {
  if (choice.kind === "memory") return undefined;
  const port = Number(choice.port);
  if (!Number.isInteger(port) || port < MIN_PORT || port > MAX_PORT) {
    return `the sandbox agent port is a number from ${String(MIN_PORT)} to ${String(MAX_PORT)}`;
  }
  const token = choice.token.trim();
  if (token === "") return "enter the sandbox agent's token, or choose the in-memory machine";
  const url = new URL(`${AGENT_PREFIX}/${String(port)}`, origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";

  return { kind: "remote", url: url.href, token };
}
