import {
  frameMessageSchema,
  type FrameMessage,
  type Scenario,
  type TerminalInput,
} from "../host/protocol.ts";
import { serveFailedSchema } from "./session-protocol.ts";

/** The processor count the process sees when the browser does not say. */
const FALLBACK_CORES = 2;

/**
 * Runs the CLI of `scenario` on its session: two workers, one that runs the CLI and one that holds the session's connection, joined by a channel. Resolves when the CLI has posted its outcome, or the session could not be opened; the workers end with it. The frame's removal ends them as well.
 */
export async function startSessionRun(
  scenario: Readonly<Scenario>,
  post: (message: FrameMessage) => void,
  input: (deliver: (message: TerminalInput) => void) => void,
): Promise<void> {
  const { session } = scenario;
  if (session === undefined) throw new TypeError("the scenario names no session");
  const files = new Worker(new URL("./session-io-worker.ts", import.meta.url), {
    type: "module",
  });
  const cli = new Worker(new URL("./cli-worker.ts", import.meta.url), { type: "module" });
  const channel = new MessageChannel();
  files.postMessage(
    {
      type: "serve",
      session,
      env: scenario.env,
      cwd: scenario.cwd,
      cpuCount: navigator.hardwareConcurrency > 0 ? navigator.hardwareConcurrency : FALLBACK_CORES,
      port: channel.port2,
    },
    [channel.port2],
  );
  cli.postMessage({ type: "run", scenario, port: channel.port1 }, [channel.port1]);
  input((message) => {
    cli.postMessage(message);
  });

  return new Promise<void>((resolve) => {
    const end = (): void => {
      files.terminate();
      cli.terminate();
      resolve();
    };
    cli.addEventListener("message", (event) => {
      const message = frameMessageSchema.parse(event.data);
      post(message);
      if (message.type === "done") end();
    });
    cli.addEventListener("error", (event) => {
      post({
        type: "done",
        out: { stdout: "", stderr: "" },
        exit: null,
        errors: [`runner: the process thread failed: ${event.message}`],
      });
      end();
    });
    files.addEventListener("message", (event) => {
      const failed = serveFailedSchema.parse(event.data);
      post({
        type: "done",
        out: { stdout: "", stderr: "" },
        exit: null,
        errors: [`runner: the session ${session} could not be opened: ${failed.message}`],
      });
      end();
    });
  });
}
