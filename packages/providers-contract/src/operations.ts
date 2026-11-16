/**
 * Every operation of every capability, as a Zod request and a Zod response. These schemas are the contract: the provider interfaces, the wire protocol and the conformance suite are all derived from them, so an operation exists in exactly one place.
 */
import { z } from "zod";

/** Bytes, as a provider's callers hold them. On the wire they travel base64 encoded (`protocol.ts`). */
const bytes = z.instanceof(Uint8Array);
const absolutePath = z.string().min(1);
const fd = z.number().int().nonnegative();

/** What a path names. */
export const nodeTypeSchema = z.enum(["file", "directory", "symlink", "other"]);

/** The metadata of a node: the fields Node's `Stats` is built from. */
export const statSchema = z.object({
  type: nodeTypeSchema,
  mode: z.number().int(),
  size: z.number().nonnegative(),
  uid: z.number().int(),
  gid: z.number().int(),
  ino: z.number().int(),
  nlink: z.number().int(),
  atimeMs: z.number(),
  mtimeMs: z.number(),
  ctimeMs: z.number(),
  birthtimeMs: z.number(),
});

/** The metadata of a node. */
export type StatData = z.infer<typeof statSchema>;

/** One operation: the schema its request must satisfy and the one its response does. */
function operation<Request extends z.ZodType, Response extends z.ZodType>(
  request: Request,
  response: Response,
): Readonly<{ request: Request; response: Response }> {
  return { request, response };
}

const none = z.undefined();
/** Node's string open flags: portable, unlike the numeric ones, which differ between platforms. */
const flags = z.enum(["r", "r+", "w", "w+", "a", "a+", "wx", "wx+", "ax", "ax+"]);

/** The file system. Paths are absolute: the shim resolves a relative path against the process's working directory before it asks. */
export const fileSystemOperations = {
  stat: operation(z.object({ path: absolutePath, follow: z.boolean() }), statSchema),
  readFile: operation(z.object({ path: absolutePath }), bytes),
  writeFile: operation(
    z.object({
      path: absolutePath,
      data: bytes,
      /** `w` truncates or creates, `a` appends or creates, `wx` creates and fails when the file exists. */
      flag: z.enum(["w", "a", "wx"]),
      mode: z.number().int().optional(),
    }),
    none,
  ),
  readdir: operation(
    z.object({ path: absolutePath }),
    z.array(z.object({ name: z.string(), type: nodeTypeSchema })),
  ),
  mkdir: operation(
    z.object({ path: absolutePath, recursive: z.boolean(), mode: z.number().int().optional() }),
    /** The first directory created, when `recursive` made any. */
    z.string().optional(),
  ),
  rmdir: operation(z.object({ path: absolutePath }), none),
  unlink: operation(z.object({ path: absolutePath }), none),
  rm: operation(z.object({ path: absolutePath, recursive: z.boolean(), force: z.boolean() }), none),
  rename: operation(z.object({ from: absolutePath, to: absolutePath }), none),
  copyFile: operation(z.object({ from: absolutePath, to: absolutePath }), none),
  symlink: operation(z.object({ target: z.string(), path: absolutePath }), none),
  readlink: operation(z.object({ path: absolutePath }), z.string()),
  realpath: operation(z.object({ path: absolutePath }), z.string()),
  chmod: operation(z.object({ path: absolutePath, mode: z.number().int() }), none),
  utimes: operation(
    z.object({ path: absolutePath, atimeMs: z.number(), mtimeMs: z.number() }),
    none,
  ),
  truncate: operation(
    z.object({ path: absolutePath, length: z.number().int().nonnegative() }),
    none,
  ),
  mkdtemp: operation(z.object({ prefix: z.string().min(1) }), z.string()),
  open: operation(z.object({ path: absolutePath, flags, mode: z.number().int().optional() }), fd),
  close: operation(z.object({ fd }), none),
  read: operation(
    z.object({ fd, length: z.number().int().nonnegative(), position: z.number().int().nullable() }),
    bytes,
  ),
  write: operation(
    z.object({ fd, data: bytes, position: z.number().int().nullable() }),
    z.number().int().nonnegative(),
  ),
  fstat: operation(z.object({ fd }), statSchema),
  ftruncate: operation(z.object({ fd, length: z.number().int().nonnegative() }), none),
};

/** Where one of a process's output channels goes. */
export const sinkSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("capture") }),
  z.object({ kind: z.literal("discard") }),
  /** Written to a file of the provider's own file system, as `command > path` or `>> path` would. */
  z.object({ kind: z.literal("file"), path: absolutePath, append: z.boolean() }),
]);

/** Where an output channel goes. */
export type Sink = z.infer<typeof sinkSchema>;

/** The exit of a process: its status, or the signal that ended it. */
export const exitSchema = z.object({
  status: z.number().int().nullable(),
  signal: z.string().nullable(),
  stdout: bytes,
  stderr: bytes,
});

/** Running programs. */
export const execOperations = {
  run: operation(
    z.object({
      /** What to run: a command line for the provider's shell, or a program and its arguments with no shell. */
      command: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("shell"), line: z.string() }),
        z.object({ kind: z.literal("program"), file: z.string(), args: z.array(z.string()) }),
      ]),
      cwd: absolutePath,
      env: z.record(z.string(), z.string()),
      stdin: bytes.optional(),
      stdout: sinkSchema,
      stderr: sinkSchema,
    }),
    exitSchema,
  ),
};

/** What the host is: the facts `os` and `process` report. */
export const hostInfoSchema = z.object({
  platform: z.string(),
  arch: z.string(),
  release: z.string(),
  hostname: z.string(),
  homedir: absolutePath,
  tmpdir: absolutePath,
  username: z.string(),
  uid: z.number().int(),
  gid: z.number().int(),
  shell: z.string(),
  cpuCount: z.number().int().positive(),
  totalMemory: z.number().nonnegative(),
  freeMemory: z.number().nonnegative(),
  /** Where a new process starts, and the environment it starts with. */
  cwd: absolutePath,
  env: z.record(z.string(), z.string()),
});

/** What the host is. */
export type HostInfo = z.infer<typeof hostInfoSchema>;

/** The host. */
export const processOperations = {
  info: operation(z.object({}), hostInfoSchema),
};

/** Every capability and its operations. */
export const capabilities = {
  fs: fileSystemOperations,
  exec: execOperations,
  process: processOperations,
} as const;

/** The name of a capability. */
export type CapabilityName = keyof typeof capabilities;
