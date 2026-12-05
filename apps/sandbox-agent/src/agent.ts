/**
 * The sandbox agent: a node provider confined to one directory, served to one authenticated client at a time.
 */
import { realpathSync } from "node:fs";
import path from "node:path";
import { createNodeProvider } from "provider-node/node-provider.ts";
import type { OsSandboxMode } from "provider-node/os-sandbox.ts";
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
  /** Whether the client may make connections and HTTP exchanges from this machine. Default false. */
  allowNetwork?: boolean;
  /** The most background processes the client may hold at once. Default the node provider's. */
  maxProcesses?: number;
  /** Where the client's processes start, and the working directory its host information reports: a directory inside the root. Default the root, which is also the home directory the host information reports. */
  cwd?: string;
  /** OS-level process and network sandboxing mode (`"auto"` default, `"required"`, or `"off"`). */
  sandbox?: OsSandboxMode;
  /** Additional host paths allowed read-only inside OS sandboxing (never writable). */
  allowRead?: readonly string[];
}

/**
 * Starts the agent.
 * @throws Error - The token is empty: an agent that anyone can use is not a sandbox; or the working directory is not a directory inside the root.
 */
export async function startSandboxAgent(options: Readonly<AgentOptions>): Promise<RunningServer> {
  if (options.token === "") throw new Error("the sandbox agent needs a token");
  if (options.cwd !== undefined) {
    const root = realpathSync(options.root);
    const relative = path.relative(root, realpathSync(options.cwd));
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new Error(
        `the working directory ${options.cwd} is not inside the root ${options.root}`,
      );
    }
  }
  const provider = createNodeProvider({
    root: options.root,
    ...(options.allowExec === undefined ? {} : { allowExec: options.allowExec }),
    ...(options.allowNetwork === undefined ? {} : { allowNetwork: options.allowNetwork }),
    ...(options.maxProcesses === undefined ? {} : { maxProcesses: options.maxProcesses }),
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.sandbox === undefined ? {} : { osSandbox: options.sandbox }),
    ...(options.allowRead === undefined ? {} : { extraReadPaths: options.allowRead }),
  });

  return serve({
    provider: provider.async,
    token: options.token,
    port: options.port,
    onClientClose: provider.endConnection,
    ...(options.host === undefined ? {} : { host: options.host }),
  });
}
