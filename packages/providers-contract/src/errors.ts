/**
 * The error a provider reports: a POSIX code, the call that failed and the paths involved, as plain data a wire can carry and a shim can turn into Node's error shape.
 */
import { z } from "zod";

/** The codes the file system operations report, with the meaning they have in POSIX. */
export const ERROR_CODES = [
  "ENOENT",
  "EEXIST",
  "ENOTDIR",
  "EISDIR",
  "ENOTEMPTY",
  "EACCES",
  "EPERM",
  "EBADF",
  "EINVAL",
  "ELOOP",
  "EMFILE",
  "EXDEV",
  "ENOSYS",
  "EIO",
] as const;

/** One of the codes in `ERROR_CODES`. */
export type ErrorCode = (typeof ERROR_CODES)[number];

/** An error as data: what travels in a response and what a provider's callers receive. */
export const errorDataSchema = z.object({
  code: z.enum(ERROR_CODES),
  /** The operation that failed, named as Node names the system call (`open`, `stat`, `rename`). */
  syscall: z.string(),
  path: z.string().optional(),
  dest: z.string().optional(),
  message: z.string(),
});

/** An error as data. */
export type ErrorData = z.infer<typeof errorDataSchema>;

/** The error a provider throws, or rejects with: it carries its `ErrorData`. */
export class ProviderError extends Error {
  readonly data: ErrorData;

  constructor(data: Readonly<ErrorData>) {
    super(data.message);
    this.name = "ProviderError";
    this.data = data;
  }
}

/** The text POSIX gives each code, as Node's messages use it. */
const DESCRIPTIONS: Record<ErrorCode, string> = {
  ENOENT: "no such file or directory",
  EEXIST: "file already exists",
  ENOTDIR: "not a directory",
  EISDIR: "illegal operation on a directory",
  ENOTEMPTY: "directory not empty",
  EACCES: "permission denied",
  EPERM: "operation not permitted",
  EBADF: "bad file descriptor",
  EINVAL: "invalid argument",
  ELOOP: "too many symbolic links encountered",
  EMFILE: "too many open files",
  EXDEV: "cross-device link not permitted",
  ENOSYS: "function not implemented",
  EIO: "i/o error",
};

/** A `ProviderError` for a failed call (`paths` names the path and, for a rename or link, the destination), with the message Node would print: `ENOENT: no such file or directory, open '/x'`. */
export function providerError(
  code: ErrorCode,
  syscall: string,
  paths: Readonly<{ path?: string; dest?: string }> = {},
): ProviderError {
  const { path, dest } = paths;
  const where = path === undefined ? "" : ` '${path}'${dest === undefined ? "" : ` -> '${dest}'`}`;

  return new ProviderError({
    code,
    syscall,
    ...(path === undefined ? {} : { path }),
    ...(dest === undefined ? {} : { dest }),
    message: `${code}: ${DESCRIPTIONS[code]}, ${syscall}${where}`,
  });
}

/** Whether a thrown value is a `ProviderError`. */
export function isProviderError(value: unknown): value is ProviderError {
  return value instanceof ProviderError;
}
