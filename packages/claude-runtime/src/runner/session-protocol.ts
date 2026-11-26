import { z } from "zod";
import { filesSchema, remoteMachineSchema, scenarioSchema } from "../host/protocol.ts";

/** What either kind of serve request carries of the sign-in files the page holds (see `host/held.ts`): the files by name, and the run's `CLAUDE_CONFIG_DIR` when it sets one, so the thread finds the directory they belong in. */
const heldSchema = z.object({
  held: filesSchema,
  configDir: z.string().optional(),
});

/** What the frame tells the thread that serves the session's files: which session, the host it reports, the sign-in files it holds, and the port on which the process's thread talks to it. */
export const serveSessionSchema = heldSchema.extend({
  type: z.literal("serve"),
  session: z.string(),
  env: z.record(z.string(), z.string()),
  cwd: z.string(),
  cpuCount: z.number(),
  port: z.instanceof(MessagePort),
});

/** What the frame tells the thread that holds the connection to a sandbox agent: the agent, the sign-in files it holds, and the port on which the process's thread talks to it. */
export const serveMachineSchema = heldSchema.extend({
  type: z.literal("serve-machine"),
  machine: remoteMachineSchema,
  port: z.instanceof(MessagePort),
});

/** What the frame tells the thread that serves the process's provider: a session's files in the browser, or a sandbox agent. */
export const serveSchema = z.discriminatedUnion("type", [serveSessionSchema, serveMachineSchema]);

/** A message to the thread that serves the process's provider. */
export type Serve = z.infer<typeof serveSchema>;

/** What the frame tells the process's thread: the scenario, and the port to the thread that serves the session's files. */
export const runSchema = z.object({
  type: z.literal("run"),
  scenario: scenarioSchema,
  port: z.instanceof(MessagePort),
});

/** A message from the thread that serves the provider to the frame: the session could not be opened, or the agent could not be reached or refused the token. */
export const serveFailedSchema = z.object({ type: z.literal("serve-failed"), message: z.string() });
