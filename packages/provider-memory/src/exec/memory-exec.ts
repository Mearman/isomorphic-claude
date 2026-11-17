/**
 * The in-memory provider's `exec` capability: a command line runs in the JavaScript shell and a program in its JavaScript implementation, over the provider's own file system.
 */
import path from "path-browserify";
import { providerError } from "providers-contract/errors.ts";
import type { Sink } from "providers-contract/operations.ts";
import type { RequestOf, SyncCapability, SyncFileSystem } from "providers-contract/provider.ts";
import { withFileSystem } from "./fs-port.ts";
import { createMemoryProcesses } from "./memory-processes.ts";
import { SpawnError, runProgram } from "./shell.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Delivers `text` to one output channel: held for the caller, dropped, or written to a file of the provider's file system. */
function deliver(sink: Sink, text: string, fileSystem: SyncFileSystem): Uint8Array<ArrayBuffer> {
  if (sink.kind === "capture") return encoder.encode(text);
  if (sink.kind === "file") {
    fileSystem.mkdir({ path: path.dirname(sink.path), recursive: true });
    fileSystem.writeFile({
      path: sink.path,
      data: encoder.encode(text),
      flag: sink.append ? "a" : "w",
    });
  }

  return new Uint8Array(0);
}

/** The `exec` capability over `fileSystem`. */
export function createMemoryExec(fileSystem: SyncFileSystem): SyncCapability<"exec"> {
  const run = (request: RequestOf<"exec", "run">): ReturnType<SyncCapability<"exec">["run"]> => {
    let stdout = "";
    let stderr = "";
    const [command, args] =
      request.command.kind === "shell"
        ? (["bash", ["-c", request.command.line]] as const)
        : ([request.command.file, request.command.args] as const);
    let status: number;
    try {
      status = withFileSystem(fileSystem, request.cwd, () =>
        runProgram(
          command,
          args,
          { env: request.env, cwd: request.cwd },
          {
            out: (text) => {
              stdout += text;
            },
            err: (text) => {
              stderr += text;
            },
            stdinText: () => (request.stdin === undefined ? "" : decoder.decode(request.stdin)),
          },
        ),
      );
    } catch (error) {
      if (error instanceof SpawnError) {
        throw providerError("ENOENT", "spawn", {
          path: request.command.kind === "program" ? request.command.file : command,
        });
      }
      throw error;
    }

    return {
      status,
      signal: null,
      stdout: deliver(request.stdout, stdout, fileSystem),
      stderr: deliver(request.stderr, stderr, fileSystem),
    };
  };

  return { run, ...createMemoryProcesses(run) };
}
