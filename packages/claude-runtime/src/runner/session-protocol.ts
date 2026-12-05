import { z } from "zod";
import {
  filesSchema,
  remoteMachineSchema,
  scenarioSchema,
  sessionStorageSchema,
} from "../host/protocol.ts";

/** What either kind of serve request carries of the credentials the page holds (see `host/held.ts`): the files by held name, and the run's variables that move their locations, so the thread finds the directories they belong in on the machine. */
const heldSchema = z.object({
  held: filesSchema,
  heldEnv: z.record(z.string(), z.string()),
});

/** What the frame tells the thread that serves the session's files: which session, the host it reports, the sign-in files it holds, and the port on which the process's thread talks to it. */
export const serveSessionSchema = heldSchema.extend({
  type: z.literal("serve"),
  session: z.string(),
  storage: sessionStorageSchema.optional(),
  localId: z.string().optional(),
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
