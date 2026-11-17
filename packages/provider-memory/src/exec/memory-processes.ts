/**
 * The in-memory provider's background operations. Its programs run in the calling thread to completion, so a started program has always ended by the time `start` returns: the process table holds what each one wrote and how it ended, and the provider says so by reporting no `background` support.
 */
import { providerError } from "providers-contract/errors.ts";
import { RETAINED_OUTPUT_BYTES } from "providers-contract/process-constants.ts";
import type { ReadResult } from "providers-contract/operations.ts";
import type { RequestOf, SyncCapability } from "providers-contract/provider.ts";

/** The most processes, finished and not yet released, the table holds. */
export const MAX_PROCESSES = 64;

/** One output channel of a finished process: the last `RETAINED_OUTPUT_BYTES` of what it wrote, and how many bytes came before them. */
interface Output {
  readonly kept: Uint8Array;
  readonly lost: number;
}

/** What a finished process wrote and how it ended. */
interface Finished {
  readonly stdout: Output;
  readonly stderr: Output;
  readonly status: number | null;
}

/** The output limited to what a reader may be given. */
function retained(all: Uint8Array): Output {
  const lost = Math.max(0, all.length - RETAINED_OUTPUT_BYTES);

  return { kept: all.subarray(lost), lost };
}

/** The bytes of `output` from `cursor` (or the first byte kept, when the cursor is older), at most `max` of them, the cursor after them and how many bytes were lost between the cursor and the first. */
function slice(
  output: Output,
  cursor: number,
  max: number,
): { bytes: Uint8Array<ArrayBuffer>; next: number; dropped: number } {
  const total = output.lost + output.kept.length;
  if (cursor > total) throw providerError("EINVAL", "read");
  const from = Math.max(cursor, output.lost);
  const bytes = Uint8Array.from(output.kept.subarray(from - output.lost, from - output.lost + max));

  return { bytes, next: from + bytes.length, dropped: from - cursor };
}

/** The background operations over `run`, which this table calls for each `start`. */
export function createMemoryProcesses(
  run: SyncCapability<"exec">["run"],
): Pick<SyncCapability<"exec">, "start" | "read" | "write" | "signal" | "release"> {
  const table = new Map<string, Finished>();
  let counter = 0;
  const finished = (id: string, syscall: string): Finished => {
    const entry = table.get(id);
    if (entry === undefined) throw providerError("ESRCH", syscall);

    return entry;
  };

  return {
    start: (request: RequestOf<"exec", "start">) => {
      if (table.size >= MAX_PROCESSES) throw providerError("EAGAIN", "spawn");
      const result = run({
        command: request.command,
        cwd: request.cwd,
        env: request.env,
        ...(request.stdin === undefined ? {} : { stdin: request.stdin }),
        stdout: { kind: "capture" },
        stderr: { kind: "capture" },
      });
      counter += 1;
      const id = `p${String(counter)}`;
      table.set(id, {
        stdout: retained(result.stdout),
        stderr: retained(result.stderr),
        status: result.status,
      });

      return { id };
    },
    read: (request): ReadResult => {
      const entry = finished(request.id, "read");
      const max = request.maxBytes ?? Number.MAX_SAFE_INTEGER;
      const out = slice(entry.stdout, request.cursor.stdout, max);
      const err = slice(entry.stderr, request.cursor.stderr, max);

      return {
        stdout: out.bytes,
        stderr: err.bytes,
        cursor: { stdout: out.next, stderr: err.next },
        dropped: { stdout: out.dropped, stderr: err.dropped },
        exit: { status: entry.status, signal: null },
        end:
          out.next === entry.stdout.lost + entry.stdout.kept.length &&
          err.next === entry.stderr.lost + entry.stderr.kept.length,
      };
    },
    write: (request) => {
      finished(request.id, "write");

      throw providerError("EPIPE", "write");
    },
    signal: (request) => {
      finished(request.id, "kill");

      return undefined;
    },
    release: (request) => {
      finished(request.id, "release");
      table.delete(request.id);

      return undefined;
    },
  };
}
