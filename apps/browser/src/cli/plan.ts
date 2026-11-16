import path from "node:path";
import { z } from "zod";
import { MAX_GATEWAY_PORT, MIN_GATEWAY_PORT } from "../server/proxy.ts";

/** The port the Spark's Sovereign gateway listens on, on the Spark. */
const REMOTE_GATEWAY_PORT = 8081;

/** The ssh host name of the Spark, as the user's ssh configuration names it. */
/** The local port the forward listens on unless `GATEWAY_LOCAL_PORT` says otherwise. */
const DEFAULT_GATEWAY_LOCAL_PORT = 18081;

/** The port the server listens on unless `PORT` says otherwise. */
const DEFAULT_SERVER_PORT = 18795;

const REMOTE_HOST = "spark";

/** The loopback address the forward and the server bind to. */
const LOOPBACK = "127.0.0.1";

/** A TCP port the user may set: the gateway proxy only reaches 1024 and above. */
const portSchema = z.coerce.number().int().min(MIN_GATEWAY_PORT).max(MAX_GATEWAY_PORT);

/** The settings `planStartUi` reads from the environment, each with its default. */
const environmentSchema = z.object({
  GATEWAY_LOCAL_PORT: portSchema.default(DEFAULT_GATEWAY_LOCAL_PORT),
  PORT: portSchema.default(DEFAULT_SERVER_PORT),
});

/** A process to start: the program, its arguments and the environment variables it is given on top of the parent's. */
export interface Command {
  program: string;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
}

/** What `start-ui` runs: the two commands, the address of the page and the port that the page's gateway field takes. */
export interface Plan {
  forward: Command;
  server: Command;
  url: string;
  gatewayPort: number;
  dryRun: boolean;
}

/** The inputs of `planStartUi`. */
export interface PlanInput {
  /** The repository root, which the page and bundle directories sit under. */
  root: string;
  /** The process environment, as far as `GATEWAY_LOCAL_PORT` and `PORT` go. */
  env: Readonly<Record<string, string | undefined>>;
  /** The command-line arguments after the script name. */
  argv: readonly string[];
}

/**
 * Works out what `start-ui` runs, from its inputs alone: an `ssh` forward from a local port to the Spark's gateway, and the server for the built page in `dist/page` and bundle in `dist`.
 * Throws when a port setting is not an integer from 1024 to 65535.
 */
export function planStartUi(input: PlanInput): Plan {
  const settings = environmentSchema.parse({
    GATEWAY_LOCAL_PORT: input.env["GATEWAY_LOCAL_PORT"],
    PORT: input.env["PORT"],
  });

  return {
    forward: {
      program: "ssh",
      args: [
        "-o",
        "BatchMode=yes",
        "-o",
        "ExitOnForwardFailure=yes",
        "-N",
        "-L",
        `${LOOPBACK}:${String(settings.GATEWAY_LOCAL_PORT)}:${LOOPBACK}:${String(REMOTE_GATEWAY_PORT)}`,
        REMOTE_HOST,
      ],
      env: {},
    },
    server: {
      program: "node",
      args: [path.join(input.root, "src/server/main.ts")],
      env: {
        PORT: String(settings.PORT),
        HOST: LOOPBACK,
        PAGE_DIR: path.join(input.root, "dist/page"),
        BUNDLE_DIR: path.join(input.root, "dist"),
      },
    },
    url: `http://${LOOPBACK}:${String(settings.PORT)}/`,
    gatewayPort: settings.GATEWAY_LOCAL_PORT,
    dryRun: input.argv.includes("--dry-run"),
  };
}

/** A command as one shell-readable line. */
function line(command: Command): string {
  const env = Object.entries(command.env).map(([name, value]) => `${name}=${value}`);

  return [...(env.length > 0 ? ["env", ...env] : []), command.program, ...command.args].join(" ");
}

/** The text `--dry-run` prints: both commands and the page address, which a person can read before anything starts. */
export function describePlan(plan: Plan): string {
  return [
    `forward: ${line(plan.forward)}`,
    `server:  ${line(plan.server)}`,
    `page:    ${plan.url}  (gateway port field: ${String(plan.gatewayPort)})`,
  ].join("\n");
}
