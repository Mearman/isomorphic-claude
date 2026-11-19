import { z } from "zod";

/** How the browser runner supports a name: it reaches the CLI unchanged, or the runtime provides what the name asks for, or it can be given as an extra flag. */
const supported = z.object({
  status: z.enum(["passthrough", "shimmed", "settable"]),
  note: z.string().optional(),
  /** The repository path of the test that fails if this name stops working. */
  test: z.string().min(1),
});

/** A name the browser runner cannot honour, with what is missing. */
const unsupported = z.object({
  status: z.literal("unsupported"),
  reason: z.string().min(1),
  /** The repository path of the test that shows the runner refuses or ignores it as the reason says, when one does. */
  test: z.string().optional(),
});

/** What the committed manifest says of one environment variable or flag. */
export const entrySchema = z.discriminatedUnion("status", [supported, unsupported]);

/** The manifest: every environment variable and flag the two documentation pages name, each classified. */
export const manifestSchema = z.object({
  envVars: z.record(z.string(), entrySchema),
  flags: z.record(z.string(), entrySchema),
});

export type Manifest = z.infer<typeof manifestSchema>;
