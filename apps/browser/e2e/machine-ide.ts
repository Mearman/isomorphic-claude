/**
 * A stand-in for the IDE extension the CLI links to: a WebSocket server on the machine's loopback that answers the MCP handshake, and the lock file by which the CLI finds it.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { WebSocketServer } from "ws";
import type { MachineDirs, MachineServers } from "./machine-cases.ts";

/** The token the extension's lock file gives, which the CLI sends in the header of its connection. */
const AUTH_TOKEN = "machine-e2e-ide-token";

/** Options of the extension the case stands up. */
export interface IdeExtension {
  /** The address the server listens on; the CLI's default is the loopback. */
  readonly host?: string;
  /** The process id the lock file names; by default this process, which is running. */
  readonly pid?: number;
  /** The workspace folders the lock file names; by default the machine's working directory. */
  readonly workspaceFolders?: (dirs: Readonly<MachineDirs>) => readonly string[];
  /** Whether to write the lock file. Defaults to true. */
  readonly writeLock?: boolean;
}

/** Starts the extension, writes its lock file under the machine's configuration directory, and records each connection and each JSON-RPC method it receives. */
export async function startIdeExtension(
  dirs: Readonly<MachineDirs>,
  options: Readonly<IdeExtension> = {},
): Promise<MachineServers> {
  const log: string[] = [];
  const host = options.host ?? "127.0.0.1";
  const server = new WebSocketServer({ host, port: 0 });
  await new Promise<void>((resolve) => {
    server.once("listening", () => {
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("the extension must listen on a port");
  }
  server.on("connection", (socket, request) => {
    log.push(
      `connected auth=${String(request.headers["x-claude-code-ide-authorization"] === AUTH_TOKEN)} host=${request.headers.host ?? ""}`,
    );
    socket.on("message", (data) => {
      const text = Buffer.isBuffer(data)
        ? data.toString("utf8")
        : Array.isArray(data)
          ? Buffer.concat(data).toString("utf8")
          : Buffer.from(data).toString("utf8");
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed !== "object" || parsed === null || !("method" in parsed)) return;
      log.push(`method ${String(parsed.method)}`);
      if (!("id" in parsed)) return;
      socket.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: parsed.id,
          result:
            parsed.method === "initialize"
              ? {
                  protocolVersion: "2025-06-18",
                  capabilities: { tools: {} },
                  serverInfo: { name: "machine-e2e-ide", version: "1" },
                }
              : { tools: [] },
        }),
      );
    });
  });
  if (options.writeLock !== false) {
    const lockDirectory = path.join(dirs.root, ".claude", "ide");
    mkdirSync(lockDirectory, { recursive: true });
    writeFileSync(
      path.join(lockDirectory, `${String(address.port)}.lock`),
      JSON.stringify({
        pid: options.pid ?? process.pid,
        workspaceFolders: options.workspaceFolders?.(dirs) ?? [dirs.work],
        ideName: "Visual Studio Code",
        transport: "ws",
        runningInWindows: false,
        authToken: AUTH_TOKEN,
      }),
    );
  }

  return {
    values: { ide: String(address.port) },
    log: () => log,
    close: async () => {
      for (const client of server.clients) client.terminate();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}
