/**
 * What the machine script's case files share: the scripted tool call and plan builders, the words of a print run, and the readers and writers of a machine's files.
 */
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import type { Step, StepContext } from "claude-runtime/testing/mock-server.ts";

/** A scripted Bash call. */
export function bash(command: string): Step {
  return { tool: "Bash", input: { command, description: "probe" } };
}

/** A plan that makes each of `calls` in turn, one per model turn, then finishes. */
export function steps(
  ...calls: readonly Step[]
): (context: Readonly<StepContext>) => Step | undefined {
  return (context) => calls[context.results.length];
}

/** The text of a file on the machine, or an empty string when there is none. */
export function machineText(file: string): string {
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}

/** Writes an executable script. */
export function script(file: string, text: string): void {
  writeFileSync(file, text);
  chmodSync(file, 0o755);
}

/** The words of a print run in exact mode, where the page adds none of its own: a run given no `-p` would start interactive and end on the agent without a terminal. */
export const PRINT_RUN = "-p --output-format stream-json --verbose";
