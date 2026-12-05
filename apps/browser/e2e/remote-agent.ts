/**
 * What a run of the CLI through the remote provider needs: a sandbox agent as its own process, and the CLI bundle in a worker thread that talks to it.
 */
import { spawn } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { Worker } from "node:worker_threads";
import { z } from "zod";

/** The token the agent is started with and a client shows; it guards a loopback server that lives only as long as the run. */
export const TOKEN = "remote-e2e-throwaway-token";
const REPOSITORY = path.resolve(import.meta.dirname, "..");
/** The directory of the built bundle and its assets. */
export const DIST = path.join(REPOSITORY, "dist");
const AGENT_MAIN = path.join(
  path.dirname(path.resolve(REPOSITORY, "../sandbox-agent/package.json")),
  "src",
  "main.ts",
);

/** A sandbox agent started as its own process, and how to stop it. */
export interface Agent {
  readonly port: number;
  stop: () => Promise<void>;
}

/** How an agent is started beyond its root: the token (`TOKEN` by default), the directory its client's processes start in (the root by default), its environment (this process's by default) and whether its client may make connections from the machine (`--allow-net`, off by default). */
export interface AgentStart {
  readonly token?: string;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly allowNet?: boolean;
}

/** Starts the sandbox agent as a separate process confined to `root`, with the token in its environment, and reads its port from the line it prints. */
export async function startAgent(root: string, start: Readonly<AgentStart> = {}): Promise<Agent> {
  const allowRead = [
    path.join(REPOSITORY, "package.json"),
    path.join(REPOSITORY, "e2e", "mcp-echo-server.ts"),
  ];
  const child = spawn(
    process.execPath,
    [
      AGENT_MAIN,
      "--root",
      root,
      "--allow-exec",
      ...allowRead.flatMap((entry) => ["--allow-read", entry]),
      ...(start.allowNet === true ? ["--allow-net"] : []),
      ...(start.cwd === undefined ? [] : ["--cwd", start.cwd]),
    ],
    {
      env: { ...(start.env ?? process.env), SANDBOX_AGENT_TOKEN: start.token ?? TOKEN },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  const port = await new Promise<number>((resolve, reject) => {
    child.stdout.once("data", (chunk: Buffer) => {
      resolve(z.object({ port: z.number() }).parse(JSON.parse(chunk.toString())).port);
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      reject(new Error(`the sandbox agent exited with ${String(code)} before it listened`));
    });
  });

  return {
    port,
    stop: async () => {
      child.removeAllListeners("exit");
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        child.once("exit", () => {
          resolve();
        });
      });
    },
  };
}

/** What the CLI worker reports when it ends. */
const doneSchema = z.object({
  exit: z.number().nullable(),
  out: z.object({ stdout: z.string(), stderr: z.string() }),
  errors: z.array(z.string()),
  calls: z.array(z.string()),
  watch: z.object({ heard: z.boolean(), detail: z.string() }),
});

/** Runs the CLI bundle in a worker against the agent and resolves with how it ended. */
export async function runCli(
  settings: Readonly<Record<string, unknown>>,
): Promise<z.infer<typeof doneSchema>> {
  const worker = new Worker(new URL("./remote-cli.worker.ts", import.meta.url), {
    workerData: settings,
  });

  return new Promise<z.infer<typeof doneSchema>>((resolve, reject) => {
    worker.once("message", (message: unknown) => {
      resolve(doneSchema.parse(message));
    });
    worker.once("error", reject);
  }).finally(() => {
    void worker.terminate();
  });
}
