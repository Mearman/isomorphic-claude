/**
 * Every operation of every capability, as a Zod request and a Zod response. These schemas are the contract: the provider interfaces, the wire protocol and the conformance suite are all derived from them, so an operation exists in exactly one place.
 */
import { z } from "zod";
import { SIGNAL_NAMES } from "./process-constants.ts";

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

/** The size of a file system: its block size, its blocks in all, the free ones and the ones a user may use, and its file slots in all and free. */
export const statfsSchema = z.object({
  blockSize: z.number().int().positive(),
  blocks: z.number().nonnegative(),
  blocksFree: z.number().nonnegative(),
  blocksAvailable: z.number().nonnegative(),
  files: z.number().nonnegative(),
  filesFree: z.number().nonnegative(),
});

/** The size of a file system. */
export type StatfsData = z.infer<typeof statfsSchema>;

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
  /** A second name for the file `existing`, in the same file system. It shares the file's data and its inode, and the file's `nlink` counts both. A directory cannot be linked (`EPERM`), `path` must not exist (`EEXIST`), and a file is removed when its last name is. */
  link: operation(z.object({ existing: absolutePath, path: absolutePath }), none),
  /** Like `utimes`, for the symlink at `path` itself and not what it points to. For a path that is not a symlink it is `utimes`. */
  lutimes: operation(
    z.object({ path: absolutePath, atimeMs: z.number(), mtimeMs: z.number() }),
    none,
  ),
  /** The size of the file system holding `path`, in blocks of `blockSize` bytes. */
  statfs: operation(z.object({ path: absolutePath }), statfsSchema),
  /** Starts watching `path` (and, when `recursive`, everything below it) and returns the watch's id at once. Changes are read with `changes`; the watch lasts until `unwatch` or the end of the connection. The path must exist (`ENOENT`). A change made in the instant after the call returns may be missed on a host whose file watcher starts asynchronously (macOS). */
  watch: operation(
    z.object({ path: absolutePath, recursive: z.boolean() }),
    z.object({ id: z.string().min(1) }),
  ),
  /** What a watch has seen since `cursor` (start at zero), never waiting: the changes with the event (`rename` when an entry was created, removed or moved, `change` when an existing entry's data or metadata changed; writing a new file reports both, except on a host whose own file events cannot tell the two apart, where the node provider reports what the host does), the cursor to read from next and how many changes were lost because too many gathered unread. An id that is not open fails with `ESRCH`. */
  changes: operation(
    z.object({ id: z.string().min(1), cursor: z.number().int().nonnegative() }),
    z.object({
      changes: z.array(z.object({ event: z.enum(["change", "rename"]), path: absolutePath })),
      cursor: z.number().int().nonnegative(),
      dropped: z.number().int().nonnegative(),
    }),
  ),
  /** Closes a watch. An id that is not open fails with `ESRCH`. */
  unwatch: operation(z.object({ id: z.string().min(1) }), none),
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

/** What a program runs: a command line for the provider's shell, or a program and its arguments with no shell. */
const commandSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("shell"), line: z.string() }),
  z.object({ kind: z.literal("program"), file: z.string(), args: z.array(z.string()) }),
]);

/** How a process ended: its exit status, or the signal that ended it. */
export const processExitSchema = z.object({
  status: z.number().int().nullable(),
  signal: z.string().nullable(),
});

/** How a process ended. */
export type ProcessExit = z.infer<typeof processExitSchema>;

/** The exit of a run to completion: how the process ended and everything it wrote. */
export const exitSchema = processExitSchema.extend({ stdout: bytes, stderr: bytes });

/** What names a process a provider started: opaque, unique among the provider's unreleased processes. */
const processId = z.string().min(1);
/** A position in each of a process's output channels, counted in bytes since it started. */
const cursorSchema = z.object({
  stdout: z.number().int().nonnegative(),
  stderr: z.number().int().nonnegative(),
});

/** What `read` returns for one process. */
export const readSchema = z.object({
  /** The bytes of each channel from the request's cursor on (or from the oldest byte kept, when the cursor is older). */
  stdout: bytes,
  stderr: bytes,
  /** Where each channel is now: pass it to the next `read`, which also lets the provider forget what lies before it. */
  cursor: cursorSchema,
  /** How many bytes of each channel lay between the request's cursor and the first byte returned, lost because the unread output outgrew `RETAINED_OUTPUT_BYTES`. */
  dropped: cursorSchema,
  /** How the process ended, once it has; null while it runs. */
  exit: processExitSchema.nullable(),
  /** Whether nothing of either channel remains after `cursor`. A process is over for its reader when `exit` is set and `end` is true. */
  end: z.boolean(),
});

/** What `read` returns. */
export type ReadResult = z.infer<typeof readSchema>;

/** Running programs. `run` runs one to completion; `start`, `read`, `write`, `signal` and `release` run one in the background and let the caller follow it, and none of them waits for the program. */
export const execOperations = {
  run: operation(
    z.object({
      command: commandSchema,
      cwd: absolutePath,
      env: z.record(z.string(), z.string()),
      stdin: bytes.optional(),
      stdout: sinkSchema,
      stderr: sinkSchema,
    }),
    exitSchema,
  ),
  /** Starts a program and returns at once. Its standard input is `stdin` and then stays open for `write`, unless `endStdin` closes it. A program that does not exist fails here, with `ENOENT`; a provider past its limit of processes fails with `EAGAIN`. The process counts against the limit until it is released. */
  start: operation(
    z.object({
      command: commandSchema,
      cwd: absolutePath,
      env: z.record(z.string(), z.string()),
      stdin: bytes.optional(),
      endStdin: z.boolean(),
    }),
    z.object({ id: processId }),
  ),
  /** Reads the output of a process since `cursor` (at most `maxBytes` of each channel) and says whether it has ended. It never waits, and reading the same cursor again gives the same bytes. An unknown or released id fails with `ESRCH`. */
  read: operation(
    z.object({
      id: processId,
      cursor: cursorSchema,
      maxBytes: z.number().int().positive().optional(),
    }),
    readSchema,
  ),
  /** Writes to the process's standard input, and closes it after the bytes when `end` is true. A process whose input is closed, or that has exited, fails with `EPIPE`. */
  write: operation(z.object({ id: processId, data: bytes, end: z.boolean() }), none),
  /** Sends a signal to the process and to every process it started. A signal to a process that has already exited does nothing. */
  signal: operation(z.object({ id: processId, signal: z.enum(SIGNAL_NAMES) }), none),
  /** Forgets a process that has exited, freeing its place and its unread output. A process that still runs fails with `EBUSY`. */
  release: operation(z.object({ id: processId }), none),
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
  /** Whether a started program keeps running after `start` returns. A provider that cannot (the in-memory one runs a program to completion inside `start`) says false: its processes have always ended by the first `read` and their input is closed. */
  background: z.boolean(),
  /** Whether the `net` operations make connections from the provider's own machine. A provider that does not (one that holds no network of its own, or one whose network was not allowed) says false, and every `net` operation fails with `EACCES`. */
  network: z.boolean(),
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

/** What names a connection or an exchange a provider opened: opaque, unique among the provider's open ones. */
const netId = z.string().min(1);

/** The TLS a connection or an exchange is made with, as Node's `tls.connect` takes it: PEM text for the certificates and the key. Without it a connection is plain TCP; an `https` exchange always uses TLS, with these options or the machine's defaults. */
export const tlsOptionsSchema = z.object({
  /** The certificate authorities to trust in place of the machine's default set. */
  ca: z.array(z.string()).optional(),
  /** The client certificate chain shown to a server that asks for one. */
  cert: z.string().optional(),
  /** The private key of the client certificate. */
  key: z.string().optional(),
  /** The passphrase the key is encrypted with. */
  passphrase: z.string().optional(),
  /** The name the server is asked for and its certificate is checked against. Default the host. */
  servername: z.string().optional(),
  /** Whether a server whose certificate the trusted authorities do not vouch for is refused. Default true. */
  rejectUnauthorized: z.boolean().optional(),
});

/** The highest TCP port number. */
const MAX_PORT = 65_535;
/** The lowest and highest status code HTTP carries (three digits, the first non-zero). */
const MIN_HTTP_STATUS = 100;
const MAX_HTTP_STATUS = 999;

/** The TLS of a connection or an exchange. */
export type TlsOptions = z.infer<typeof tlsOptionsSchema>;

/** Where a connection goes: a host and port, or a socket path on the provider's machine. */
export const netTargetSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("tcp"),
    host: z.string().min(1),
    port: z.number().int().min(1).max(MAX_PORT),
  }),
  z.object({ kind: z.literal("unix"), path: absolutePath }),
]);

/** Where a connection goes. */
export type NetTarget = z.infer<typeof netTargetSchema>;

/** How a connection or an exchange stands: still connecting, open, or over (closed by either side, or failed, when `error` is set). */
export const netStateSchema = z.enum(["connecting", "open", "closed"]);

/** What `read` returns for one connection. */
export const netReadSchema = z.object({
  /** The bytes received from the request's cursor on (or from the oldest byte kept, when the cursor is older). */
  data: bytes,
  /** Where the received bytes are now: pass it to the next `read`. */
  cursor: z.number().int().nonnegative(),
  /** How many bytes lay between the request's cursor and the first byte returned, lost because the unread data outgrew `RETAINED_OUTPUT_BYTES`. */
  dropped: z.number().int().nonnegative(),
  state: netStateSchema,
  /** Why the connection failed, as Node's error code and message (`ECONNREFUSED`, a TLS code such as `UNABLE_TO_VERIFY_LEAF_SIGNATURE`), or null. */
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
  /** Whether the peer has ended its side and nothing remains after `cursor`. */
  end: z.boolean(),
});

/** What `read` returns for one connection. */
export type NetReadResult = z.infer<typeof netReadSchema>;

/** The head of an exchange's response. */
export const responseHeadSchema = z.object({
  status: z.number().int().min(MIN_HTTP_STATUS).max(MAX_HTTP_STATUS),
  statusText: z.string(),
  /** Every header as received, in order, a name repeated for each of its values. */
  headers: z.array(z.tuple([z.string(), z.string()])),
});

/** What `response` returns for one exchange. */
export const exchangeReadSchema = z.object({
  /** The response's head, once it has arrived; null before then. */
  head: responseHeadSchema.nullable(),
  /** The body bytes from the request's cursor on. */
  body: bytes,
  cursor: z.number().int().nonnegative(),
  dropped: z.number().int().nonnegative(),
  /** Why the exchange failed, before or after its head, as Node's error code and message; null while it goes well. */
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
  /** Whether the whole body has arrived and nothing remains after `cursor`. */
  end: z.boolean(),
});

/** What `response` returns. */
export type ExchangeReadResult = z.infer<typeof exchangeReadSchema>;

/** Connections and HTTP exchanges made from the provider's machine, with its resolver, its routes and the TLS options given. Like `exec`, nothing waits: an operation starts or advances and returns, and the caller polls `read` or `response`. Every connection and exchange is closed when the client's connection ends. A provider whose host information says `network: false` fails every operation with `EACCES`. */
export const netOperations = {
  /** Opens a connection to `target`, over TLS when `tls` is given, and returns at once. A refused or failed connection shows in `read` as `closed` with its error. */
  connect: operation(
    z.object({ target: netTargetSchema, tls: tlsOptionsSchema.optional() }),
    z.object({ id: netId }),
  ),
  /** Reads what a connection has received since `cursor` (at most `maxBytes`), never waiting. An unknown id fails with `ESRCH`. */
  read: operation(
    z.object({
      id: netId,
      cursor: z.number().int().nonnegative(),
      maxBytes: z.number().int().positive().optional(),
    }),
    netReadSchema,
  ),
  /** Sends bytes on a connection, and ends its sending side after them when `end` is true; bytes written while it connects are sent once it is open. A connection that is closed or whose sending side has ended fails with `EPIPE`. */
  write: operation(z.object({ id: netId, data: bytes, end: z.boolean() }), none),
  /** Closes a connection or an exchange at once and forgets it. An unknown id fails with `ESRCH`. */
  close: operation(z.object({ id: netId }), none),
  /** Starts one HTTP exchange from the provider's machine and returns at once: the request as given, through `proxy` when one is named (an `http` proxy, tunnelled with `CONNECT` for an `https` address), with `tls` for an `https` address, and to `socketPath` on the machine instead of the address's host when one is given. Nothing is added to the request's headers beyond what HTTP/1.1 needs to carry it (`host`, the body's length and `connection`), and a redirect is the response it is, never followed. With `decompress` the body is decoded by its `content-encoding` (gzip, deflate, br) and arrives decoded, its headers unchanged. A refused or failed exchange shows in `response` with its error. */
  fetch: operation(
    z.object({
      url: z.url(),
      method: z.string().min(1),
      headers: z.array(z.tuple([z.string(), z.string()])),
      body: bytes.optional(),
      tls: tlsOptionsSchema.optional(),
      proxy: z.url().optional(),
      socketPath: absolutePath.optional(),
      decompress: z.boolean(),
    }),
    z.object({ id: netId }),
  ),
  /** Reads an exchange's response since `cursor` (at most `maxBytes` of the body), never waiting. An unknown id fails with `ESRCH`. */
  response: operation(
    z.object({
      id: netId,
      cursor: z.number().int().nonnegative(),
      maxBytes: z.number().int().positive().optional(),
    }),
    exchangeReadSchema,
  ),
  /** The certificate authorities the machine's TLS trusts, as PEM texts, as Node's `tls.getCACertificates` names the sets: `bundled` (the set the runtime ships), `system` (the operating system's store), `extra` (the file `NODE_EXTRA_CA_CERTS` names when the provider started) and `default` (what a connection trusts when given none). */
  certificates: operation(
    z.object({ store: z.enum(["default", "system", "bundled", "extra"]) }),
    z.array(z.string()),
  ),
};

/** Every capability and its operations. */
export const capabilities = {
  fs: fileSystemOperations,
  exec: execOperations,
  process: processOperations,
  net: netOperations,
} as const;

/** The name of a capability. */
export type CapabilityName = keyof typeof capabilities;
