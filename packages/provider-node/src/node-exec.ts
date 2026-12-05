/**
 * The contract's `exec` capability over real programs: a command line runs in `bash`, a program is started directly with its arguments. The programs are the host's own and see the host's whole file system: the root of the file system capability confines the files the client may name, not what a program does, so run the provider as a user, container or VM that may do what the programs may.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { providerError } from "providers-contract/errors.ts";
import type { Sink } from "providers-contract/operations.ts";
import type { SyncCapability } from "providers-contract/provider.ts";
import type { Confinement } from "./confine.ts";
import { guarded } from "./errors.ts";
import { createProcessTable, resolvesExecutable } from "./node-processes.ts";
import type { OsSandbox } from "./os-sandbox.ts";

const BYTES_PER_KIBIBYTE = 1024;
const MAX_OUTPUT_MEBIBYTES = 256;
/** The most output `run` holds in memory for one program; a program that writes more is stopped and the call fails with `EIO`. */
export const MAX_OUTPUT_BYTES = MAX_OUTPUT_MEBIBYTES * BYTES_PER_KIBIBYTE * BYTES_PER_KIBIBYTE;
const SHELL = "bash";

/** Delivers one output channel: held for the caller, dropped, or written to a file inside the root. */
function deliver(
  sink: Sink,
  bytes: Uint8Array,
  confinement: Readonly<Confinement>,
): Uint8Array<ArrayBuffer> {
  if (sink.kind === "capture") return Uint8Array.from(bytes);
  if (sink.kind === "file") {
    guarded("open", sink.path, () => {
      confinement.check(sink.path, "open");
      fs.writeFileSync(sink.path, bytes, { flag: sink.append ? "a" : "w" });
    });
  }

  return new Uint8Array(0);
}

/** The most processes, running or finished and not yet released, one provider holds unless it is told otherwise. */
export const DEFAULT_MAX_PROCESSES = 64;

/** The `exec` capability, and the means to end every process it started. */
export interface NodeExec {
  readonly exec: SyncCapability<"exec">;
  /** Kills every process that still runs and forgets them all. */
  endAll: () => void;
}

/** Options configuring {@link createNodeExec}. */
export interface NodeExecOptions {
  readonly maxProcesses?: number;
  readonly osSandbox?: Readonly<OsSandbox>;
}

/** The `exec` capability, running programs in directories inside `confinement`, holding at most `maxProcesses` background processes. */
export function createNodeExec(
  confinement: Readonly<Confinement>,
  options: Readonly<NodeExecOptions> = {},
): NodeExec {
  const maxProcesses = options.maxProcesses ?? DEFAULT_MAX_PROCESSES;
  const { osSandbox } = options;
  const table = createProcessTable({
    checkCwd: (cwd) => {
      confinement.check(cwd, "spawn");
    },
    maxProcesses,
    ...(osSandbox === undefined ? {} : { osSandbox }),
  });
  const exec: SyncCapability<"exec"> = {
    start: table.start,
    read: table.read,
    write: table.write,
    signal: table.signal,
    release: table.release,
    run: (request) => {
      confinement.check(request.cwd, "spawn");
      const [file, args] =
        request.command.kind === "shell"
          ? ([SHELL, ["-c", request.command.line]] as const)
          : ([request.command.file, request.command.args] as const);
      if (!resolvesExecutable(file, request.env))
        throw providerError("ENOENT", "spawn", { path: file });
      const wrapped = osSandbox?.wrapCommand(file, args) ?? { file, args };
      const result = spawnSync(wrapped.file, [...wrapped.args], {
        cwd: request.cwd,
        env: request.env,
        ...(request.stdin === undefined ? {} : { input: request.stdin }),
        maxBuffer: MAX_OUTPUT_BYTES,
      });
      if (result.error !== undefined) {
        const code: unknown = Reflect.get(result.error, "code");
        if (code === "ENOENT") throw providerError("ENOENT", "spawn", { path: file });
        throw providerError("EIO", "spawn", { path: file });
      }

      return {
        status: result.status,
        signal: result.signal,
        stdout: deliver(request.stdout, result.stdout, confinement),
        stderr: deliver(request.stderr, result.stderr, confinement),
      };
    },
  };

  return { exec, endAll: table.endAll };
}
