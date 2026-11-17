import { z } from "zod";
import { scenarioSchema } from "../host/protocol.ts";

/** What the frame tells the thread that serves the session's files: which session, the host it reports, and the port on which the process's thread talks to it. */
export const serveSchema = z.object({
  type: z.literal("serve"),
  session: z.string(),
  env: z.record(z.string(), z.string()),
  cwd: z.string(),
  cpuCount: z.number(),
  port: z.instanceof(MessagePort),
});

/** What the frame tells the process's thread: the scenario, and the port to the thread that serves the session's files. */
export const runSchema = z.object({
  type: z.literal("run"),
  scenario: scenarioSchema,
  port: z.instanceof(MessagePort),
});

/** A message from the thread that serves the files to the frame: the session could not be opened. */
export const serveFailedSchema = z.object({ type: z.literal("serve-failed"), message: z.string() });
