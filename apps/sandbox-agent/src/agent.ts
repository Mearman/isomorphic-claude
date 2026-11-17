/**
 * The sandbox agent: a node provider confined to one directory, served to one authenticated client at a time.
 */
import { createNodeProvider } from "provider-node/node-provider.ts";
import { serve } from "provider-remote/server.ts";
import type { RunningServer } from "provider-remote/server.ts";

/** What the agent is started with. */
export interface AgentOptions {
  /** The directory the client's file operations are confined to. It must exist. */
  root: string;
  /** The secret a client must show first. Empty is refused. */
  token: string;
  /** Port to listen on; 0 picks a free one. */
  port: number;
  /** Address to listen on. Default loopback only: bind a wider one only inside a network boundary of your own. */
  host?: string;
  /** Whether the client may run programs. Default false. */
  allowExec?: boolean;
  /** The most background processes the client may hold at once. Default the node provider's. */
  maxProcesses?: number;
}

/**
 * Starts the agent.
 * @throws Error - The token is empty: an agent that anyone can use is not a sandbox.
 */
export async function startSandboxAgent(options: Readonly<AgentOptions>): Promise<RunningServer> {
  if (options.token === "") throw new Error("the sandbox agent needs a token");
  const provider = createNodeProvider({
    root: options.root,
    ...(options.allowExec === undefined ? {} : { allowExec: options.allowExec }),
    ...(options.maxProcesses === undefined ? {} : { maxProcesses: options.maxProcesses }),
  });

  return serve({
    provider: provider.async,
    token: options.token,
    port: options.port,
    onClientClose: provider.endConnection,
    ...(options.host === undefined ? {} : { host: options.host }),
  });
}
