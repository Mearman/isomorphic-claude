import { z } from "zod";

/** The files of the CLI's virtual file system that the page keeps between messages: path to text content. */
export const filesSchema = z.record(z.string(), z.string());

/** Files of the virtual file system, path to text. */
export type Files = z.infer<typeof filesSchema>;

/** The size of a terminal, in character cells. */
export const terminalSizeSchema = z.object({
  cols: z.number().int().positive(),
  rows: z.number().int().positive(),
});

/** The size of a terminal, in character cells. */
export type TerminalSize = z.infer<typeof terminalSizeSchema>;

/** What the page sends a process's standard input: bytes typed or answered by the terminal emulator (or, for open input with no terminal, the lines the page writes), a change of the terminal's size, or the end of open input. */
export const terminalInputSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("input"), data: z.instanceof(Uint8Array) }),
  terminalSizeSchema.extend({ type: z.literal("resize") }),
  z.object({ type: z.literal("end") }),
]);

/** A message from the page to a process's standard input: in a terminal, or open input with none. */
export type TerminalInput = z.infer<typeof terminalInputSchema>;

/** Where the process presents Claude Code's standalone executable as installed, as its `process.execPath`: the native installer's command in the home the process presents (`HOME` of `BASE_ENV` in `scenario.ts`), which is not on the `PATH` it presents. Its file holds the shim marker, so the executable started under the name of a program it embeds runs the shims' program of that name (see the `child_process` shim). */
export const CLI_EXECUTABLE = "/home/user/.local/bin/claude";

/** A sandbox agent a process's tools run on: the WebSocket address the page server relays to it, and the token it was started with, which is shown in the connection's first message and never in the address. */
export const remoteMachineSchema = z.object({
  kind: z.literal("remote"),
  url: z.string(),
  token: z.string().min(1),
});

/** A sandbox agent a process's tools run on. */
export type RemoteMachine = z.infer<typeof remoteMachineSchema>;

/** The persistent browser store backing a session (`"idb"` multi-tab default, `"opfs"`, or mounted local directory `"fsa"`). */
export const sessionStorageSchema = z.enum(["idb", "opfs", "fsa"]);

/** What one CLI process is given: the arguments after the program name, the environment, the files, the working directory and the bundle to run, and optionally the time it may take. */
export const scenarioSchema = z.object({
  args: z.array(z.string()),
  env: z.record(z.string(), z.string()),
  files: filesSchema,
  cwd: z.string(),
  /** How long the process may run before the runner ends it; absent means it runs until it exits or is stopped. */
  timeoutMs: z.number().positive().optional(),
  /** Where the frame imports the CLI bundle from: a blob URL the page made of the bundle it loaded. */
  bundleUrl: z.string(),
  /** Bun's embedded text assets for that bundle, keyed by their `/$bunfs/` id. */
  assets: z.record(z.string(), z.string()),
  /** Optional base64-encoded embedded binary assets for that bundle, keyed by their `/$bunfs/` id. */
  binaryAssets: z.record(z.string(), z.string()).optional(),
  /** The session whose file system the process runs on, shared live with every tab that has the session open; absent means a file system in memory, seeded from `files`. */
  session: z.string().optional(),
  /** Which browser provider backs `session` (`"idb"` multi-tab default, `"opfs"`, or `"fsa"` mounted at `cwd`). */
  storage: sessionStorageSchema.optional(),
  /** Handle key in `provider-fsa`'s IndexedDB store when `storage` is `"fsa"`. */
  localId: z.string().optional(),
  /** The terminal the process runs in, which makes it interactive: its output arrives as `tty` messages and it reads `TerminalInput`. Absent means no terminal: the output is collected as text. */
  tty: terminalSizeSchema.optional(),
  /** The page server's host relay (`<origin>/relay`): every `http` or `https` address the process asks for on another origin is sent there as `<relay>/<scheme>/<authority><path>`, and the server carries it only to the hosts its own policy admits (see `relay.ts`). Absent means the process's requests go out as they are. */
  relay: z.string().optional(),
  /** The page server's loopback bridge (`ws://<origin>/loopback`, see `loopback-bridge.ts`): each port the process listens on is opened there as `<loopback>/<port>`, so connections to that port on the server's machine reach it. Absent means a port the process listens on is reached only from inside the process. */
  loopback: z.string().optional(),
  /** The credentials the CLI wrote for itself that the page holds (see `held.ts`), by held name: the run has them in memory only, never written to the session's store or to a sandbox agent, and hands them back in its `done` message. Absent means none. */
  held: filesSchema.optional(),
  /** `"open"` keeps the standard input of a process with no terminal open: the page writes to it with `input` messages while the process runs and ends it with an `end` message, as an Agent SDK host does its pipe. Absent, standard input ends at once. */
  stdin: z.literal("open").optional(),
  /** The sandbox agent whose files and programs the process's tools use, in place of a file system and shell in memory: `files` and `session` are not used, the working directory is the agent's, and `HOME`, `TMPDIR`, `PATH` and `USER` are the agent's (see `onMachine` in `machine.ts`). Absent means the machine in memory. */
  machine: remoteMachineSchema.optional(),
});

/** The scenario the page hands to a runner frame. */
export type Scenario = z.infer<typeof scenarioSchema>;

/** What the CLI has written so far to its standard output and standard error. */
export const outputSchema = z.object({ stdout: z.string(), stderr: z.string() });

/** The CLI's output so far. */
export type Output = z.infer<typeof outputSchema>;

/** The messages a runner frame posts to the page: the bytes a process with a terminal writes to it, progress while the process runs, then one final outcome. `files` is the process's files by path when it runs on a file system of its own in memory, and absent when it runs on a session, whose files the page reads from the session; `held` is the sign-in files it held at the end. */
export const frameMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("tty"), data: z.instanceof(Uint8Array) }),
  z.object({ type: z.literal("open-url"), url: z.string() }),
  z.object({ type: z.literal("progress"), out: outputSchema, files: filesSchema.optional() }),
  z.object({
    type: z.literal("done"),
    out: outputSchema,
    exit: z.number().nullable(),
    files: filesSchema.optional(),
    /** The credentials the run held when it ended, by held name (see `held.ts`); absent from a run that held none, such as a smoke test. */
    held: filesSchema.optional(),
    errors: z.array(z.string()),
  }),
]);

/** A message from a runner frame. */
export type FrameMessage = z.infer<typeof frameMessageSchema>;

const textBlockSchema = z.looseObject({ type: z.literal("text"), text: z.string() });
const toolUseBlockSchema = z.looseObject({
  type: z.literal("tool_use"),
  id: z.string(),
  name: z.string(),
  input: z.unknown().optional(),
});

/** A block of an assistant message that the page shows: text or a tool call. Other blocks, such as thinking, are not shown. */
export const assistantBlockSchema = z.discriminatedUnion("type", [
  textBlockSchema,
  toolUseBlockSchema,
]);

/** A block of a user message that answers a tool call. */
export const toolResultSchema = z.looseObject({
  type: z.literal("tool_result"),
  tool_use_id: z.string(),
  content: z.unknown().optional(),
  is_error: z.boolean().optional(),
});

const contentSchema = z.union([z.string(), z.array(z.unknown())]);

/** The lines of the CLI's stream-json output that the page reads. A line of any other type is ignored. */
export const streamEventSchema = z.discriminatedUnion("type", [
  z.looseObject({
    type: z.literal("stream_event"),
    event: z.looseObject({
      type: z.string(),
      delta: z.looseObject({ type: z.string(), text: z.string().optional() }).optional(),
    }),
  }),
  z.looseObject({
    type: z.literal("assistant"),
    message: z.looseObject({ content: z.array(z.unknown()) }),
  }),
  z.looseObject({ type: z.literal("user"), message: z.looseObject({ content: contentSchema }) }),
  z.looseObject({
    type: z.literal("result"),
    is_error: z.boolean().optional(),
    result: z.unknown().optional(),
    subtype: z.string().optional(),
    duration_ms: z.number().optional(),
    num_turns: z.number().optional(),
  }),
]);

/** One recognised line of stream-json output. */
export type StreamEvent = z.infer<typeof streamEventSchema>;

/** The session identifier any line of stream-json output may carry. */
export const sessionLineSchema = z.looseObject({ session_id: z.string() });

declare global {
  interface Window {
    /** Set by the page on itself before a runner frame loads: the frame reads it through `window.parent`. */
    __SCENARIO?: Scenario;
  }
}
