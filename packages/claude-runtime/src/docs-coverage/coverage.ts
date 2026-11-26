import { z } from "zod";

/** How the browser runner supports a name: it reaches the CLI unchanged, or the runtime provides what the name asks for, or it can be given as an extra flag, or it is an output the CLI itself sets for the processes it starts, whose test fails when the CLI stops setting it. */
const supported = z.object({
  status: z.enum(["passthrough", "shimmed", "settable", "output"]),
  note: z.string().optional(),
  /** The repository path of the test that fails if this name stops working. */
  test: z.string().min(1),
  /** `observed`: an end-to-end case drove the name through the page and saw the CLI act on it. `delivered`: a test shows the name reaches the CLI's arguments or environment, and nothing more. */
  evidence: z.enum(["observed", "delivered"]),
});

/** A name the browser runner cannot honour, with what is missing. */
const unsupported = z.object({
  status: z.literal("unsupported"),
  reason: z.string().min(1),
  /** The repository path of the check that fails when the reason stops being true: a limit run, a bundle fact, a design-fact unit test or the page's reserved names. */
  test: z.string().min(1),
});

/** What the committed manifest says of one environment variable or flag. */
export const entrySchema = z.discriminatedUnion("status", [supported, unsupported]);

/** The manifest: every environment variable and flag the two documentation pages name, each classified. */
export const manifestSchema = z.object({
  envVars: z.record(z.string(), entrySchema),
  flags: z.record(z.string(), entrySchema),
});

export type Manifest = z.infer<typeof manifestSchema>;
