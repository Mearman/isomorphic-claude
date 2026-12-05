import { heldEnv } from "../host/held.ts";
import {
  frameMessageSchema,
  type FrameMessage,
  type Scenario,
  type TerminalInput,
} from "../host/protocol.ts";
import { serveFailedSchema, type Serve } from "./session-protocol.ts";

/** The processor count the process sees when the browser does not say. */
const FALLBACK_CORES = 2;

/** A serve request before its port is added. */
type Unported<T> = T extends unknown ? Omit<T, "port"> : never;

/** What the thread that serves the provider is asked for, without the port, and how its failure is told. */
function serving(scenario: Readonly<Scenario>): {
  request: Unported<Serve>;
  failure: (message: string) => string;
} {
  const { machine, session } = scenario;
  const held = { held: scenario.held ?? {}, heldEnv: heldEnv(scenario.env) };
  if (machine !== undefined) {
    return {
      request: { type: "serve-machine", machine, ...held },
      failure: (message) =>
        `runner: the sandbox agent at ${machine.url} could not be reached or refused the token: ${message}`,
    };
  }
  if (session === undefined) throw new TypeError("the scenario names no session and no machine");

  return {
    request: {
      type: "serve",
      session,
      ...(scenario.storage === undefined ? {} : { storage: scenario.storage }),
      ...(scenario.localId === undefined ? {} : { localId: scenario.localId }),
      ...held,
      env: scenario.env,
      cwd: scenario.cwd,
      cpuCount: navigator.hardwareConcurrency > 0 ? navigator.hardwareConcurrency : FALLBACK_CORES,
    },
    failure: (message) => `runner: the session ${session} could not be opened: ${message}`,
  };
}

/**
 * Runs the CLI of `scenario` in workers: one that runs the CLI and one that holds its provider (the session's connection, or the connection to the sandbox agent the scenario names), joined by a channel. Resolves when the CLI has posted its outcome, or the provider could not be had; the workers end with it. The frame's removal ends them as well.
 */
export async function startWorkerRun(
  scenario: Readonly<Scenario>,
  post: (message: FrameMessage) => void,
  input: (deliver: (message: TerminalInput) => void) => void,
): Promise<void> {
  const { request, failure } = serving(scenario);
  const files = new Worker(new URL("./session-io-worker.ts", import.meta.url), {
    type: "module",
  });
  const cli = new Worker(new URL("./cli-worker.ts", import.meta.url), { type: "module" });
  const channel = new MessageChannel();
  files.postMessage({ ...request, port: channel.port2 }, [channel.port2]);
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
    /** Ends the run because a thread of it failed, with `failed` saying which. */
    const lose = (failed: string, event: Event): void => {
      // An error a thread threw carries its text; a thread whose script could not be loaded gets a plain event with none.
      const reason = event instanceof ErrorEvent ? event.message : "its script could not be loaded";
      post({
        type: "done",
        out: { stdout: "", stderr: "" },
        exit: null,
        errors: [`runner: ${failed} failed: ${reason}`],
      });
      end();
    };
    cli.addEventListener("error", (event) => {
      lose("the process thread", event);
    });
    // The CLI thread waits on this one inside blocking calls, so without this it would report nothing until a call's own time limit.
    files.addEventListener("error", (event) => {
      lose("the thread that serves the files", event);
    });
    files.addEventListener("message", (event) => {
      const failed = serveFailedSchema.parse(event.data);
      post({
        type: "done",
        out: { stdout: "", stderr: "" },
        exit: null,
        errors: [failure(failed.message)],
      });
      end();
    });
  });
}
