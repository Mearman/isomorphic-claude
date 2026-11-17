import { z } from "zod";

/** The directories whose files the page keeps: the working files, and the session records the CLI writes under its own home, which a later run needs to resume the conversation. */
export const KEPT_ROOTS = ["/work", "/home/user/.claude/projects"];
const KEPT_PREFIXES = KEPT_ROOTS.map((root) => `${root}/`);

/** Whether the page keeps `path`: a file below one of the kept directories, or such a directory itself. */
export function isKeptPath(path: string): boolean {
  return KEPT_ROOTS.some((root) => path === root || path.startsWith(`${root}/`));
}

/** What a thrown value or an event carries when the CLI has called `process.exit`: the shim throws an object with the exit code. */
const exitCarrier = z.looseObject({ __exit: z.number() });
const rejectionCarrier = z.looseObject({ reason: exitCarrier });

/** The exit code carried by a thrown value or an event, or `undefined` when it is an ordinary error. */
export function exitOf(value: unknown): number | undefined {
  const direct = exitCarrier.safeParse(value);
  if (direct.success) return direct.data.__exit;
  const rejected = rejectionCarrier.safeParse(value);

  return rejected.success ? rejected.data.reason.__exit : undefined;
}

/** The text files among `files` that the page keeps. */
export function keptText(files: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(files).filter(([path]) =>
      KEPT_PREFIXES.some((prefix) => path.startsWith(prefix)),
    ),
  );
}

/** The files of the shim's virtual file system that the page keeps, decoded as text. */
export function keptFiles(dump: Readonly<Record<string, Uint8Array>>): Record<string, string> {
  const decoder = new TextDecoder();
  const files: Record<string, string> = {};
  for (const [path, bytes] of Object.entries(dump)) {
    if (KEPT_PREFIXES.some((prefix) => path.startsWith(prefix)))
      files[path] = decoder.decode(bytes);
  }

  return files;
}

/** Console arguments as one line of output: strings as they are, anything else as JSON. */
export function consoleLine(args: readonly unknown[]): string {
  return args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" ");
}

/** A caught value as text for the page, from its stack when it has one, cut to `limit` characters. */
export function describeError(value: unknown, limit: number): string {
  const stack = z.looseObject({ stack: z.string() }).safeParse(value);

  return (stack.success ? stack.data.stack : String(value)).slice(0, limit);
}
