/**
 * Which machine a run's tools work on: the in-memory one inside the page, or a sandbox agent (`apps/sandbox-agent`) on this machine, reached through the page server's loopback relay. The agent's token is held like the credential: in page memory only, never stored, logged or put in an address.
 */
import { MAX_PORT, MIN_PORT } from "./scenario.ts";
import type { HostInfo } from "providers-contract/operations.ts";
import type { RemoteMachine, Scenario } from "./protocol.ts";

/** The path under the page's origin that the server relays, as a WebSocket, to a sandbox agent on a loopback port. */
export const AGENT_PREFIX = "/agent";

/** What a run's machine can be. */
export type MachineKind = "memory" | "local" | "remote";

/** Which persistent browser storage layer backs an in-memory session (`provider-idb` multi-tab default, `provider-opfs`, or mounted `provider-fsa`). */
export type SessionStorageKind = "idb" | "opfs" | "fsa";

/** The browser session storage kinds a person can pick for an in-memory machine, multi-tab IndexedDB first. */
export const STORAGE_KINDS: readonly ("idb" | "opfs")[] = ["idb", "opfs"];

/** The machine as typed: its kind, optional browser storage backend, optional mounted local directory name, and for a sandbox agent its port and token. Held in page memory only and never part of a saved session. */
export interface MachineChoice {
  readonly kind: MachineKind;
  readonly storage?: SessionStorageKind;
  readonly directoryName?: string;
  /** The loopback port the sandbox agent listens on, as typed. */
  readonly port: string;
  /** The agent's token, as typed. */
  readonly token: string;
}

/** The configured session storage for `choice`, defaulting to `"idb"`. */
export function storageOf(choice: Pick<MachineChoice, "kind" | "storage">): SessionStorageKind {
  if (choice.kind === "local") return "fsa";

  return choice.storage ?? "idb";
}

/** The machine of a page nobody has chosen one on: the in-memory one. */
export const memoryMachine: MachineChoice = { kind: "memory", port: "", token: "" };

/**
 * The machine a run uses, from the typed choice and the page's origin.
 * @returns `undefined` for the in-memory or local-directory machine, the sandbox agent to connect to, or the sentence to show when the port is not a whole number from 1024 to 65535 or the token is empty.
 */
export function machineOf(
  choice: MachineChoice,
  origin: string,
): RemoteMachine | undefined | string {
  if (choice.kind !== "remote") return undefined;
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

/** What of the host a sandbox agent reports that a process run there takes. */
export type MachineHost = Pick<HostInfo, "cwd" | "homedir" | "tmpdir" | "username" | "env">;

/**
 * The scenario of a process whose tools run on a sandbox agent, as that machine has it: the working directory, `HOME`, `TMPDIR` and `USER` are the agent's, `PATH` is the agent's own so its programs are found, and the CLI's own temporary files go to the agent's temporary directory unless the scenario names another. Nothing else of the agent's environment is taken, since it is the agent's process's own and may hold what the agent was started with. The rest of the scenario's environment, the shell included, is kept.
 */
export function onMachine(scenario: Readonly<Scenario>, host: Readonly<MachineHost>): Scenario {
  const path = host.env["PATH"];

  return {
    ...scenario,
    cwd: host.cwd,
    env: {
      ...scenario.env,
      HOME: host.homedir,
      TMPDIR: host.tmpdir,
      // The CLI keeps its own temporary files under `/tmp` unless this names another place, and an agent lets it write only inside its root.
      CLAUDE_CODE_TMPDIR: scenario.env["CLAUDE_CODE_TMPDIR"] ?? host.tmpdir,
      USER: host.username,
      ...(path === undefined ? {} : { PATH: path }),
    },
  };
}
