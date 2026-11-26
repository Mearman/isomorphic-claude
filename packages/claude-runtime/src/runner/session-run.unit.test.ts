import { afterEach, describe, expect, it, vi } from "vitest";
import type { FrameMessage, Scenario } from "../host/protocol.ts";
import { startWorkerRun } from "./session-run.ts";

/** The error event a browser fires on a worker whose script threw, which carries the error's text. */
class ThrownError extends Event {
  readonly message = "boom";

  constructor() {
    super("error");
  }
}

/** The workers a run started, in order: the one that serves the provider, then the one that runs the CLI. */
const started: FakeWorker[] = [];

class FakeWorker extends EventTarget {
  constructor() {
    super();
    started.push(this);
  }

  postMessage(): void {
    // The run under test never answers.
  }

  terminated = false;

  terminate(): void {
    this.terminated = true;
  }
}

const SCENARIO: Scenario = {
  args: [],
  env: {},
  files: {},
  cwd: "/work",
  session: "probe",
  timeoutMs: 1000,
  bundleUrl: "bundle.js",
  assets: {},
};

/** The threads a run starts, by the order it starts them in. */
const THREAD = { files: 0, cli: 1 } as const;

/** What a run posts when the thread `failed` fires `event`. */
async function posted(
  event: Event,
  failed: keyof typeof THREAD = "cli",
): Promise<readonly FrameMessage[]> {
  vi.stubGlobal("Worker", FakeWorker);
  vi.stubGlobal("ErrorEvent", ThrownError);
  const messages: FrameMessage[] = [];
  const run = startWorkerRun(
    SCENARIO,
    (message) => {
      messages.push(message);
    },
    () => undefined,
  );
  started[THREAD[failed]]?.dispatchEvent(event);
  await run;

  return messages;
}

afterEach(() => {
  vi.unstubAllGlobals();
  started.length = 0;
});

describe("startWorkerRun when the CLI thread fails", () => {
  it("reports the text of an error the thread threw", async () => {
    expect(await posted(new ThrownError())).toMatchObject([
      { type: "done", exit: null, errors: ["runner: the process thread failed: boom"] },
    ]);
  });

  // A browser fires a plain event, with no message, on a worker whose script it could not load.
  it("says the thread's script could not be loaded when the event carries no error", async () => {
    expect(await posted(new Event("error"))).toMatchObject([
      {
        type: "done",
        exit: null,
        errors: ["runner: the process thread failed: its script could not be loaded"],
      },
    ]);
  });
});

describe("startWorkerRun when the thread that serves the files fails", () => {
  // The CLI thread waits on that thread inside a blocking call, so it can report nothing itself until the call's own time limit, minutes later.
  it("ends the run at once and says that thread's script could not be loaded", async () => {
    expect(await posted(new Event("error"), "files")).toMatchObject([
      {
        type: "done",
        exit: null,
        errors: ["runner: the thread that serves the files failed: its script could not be loaded"],
      },
    ]);
    expect(started.map((worker) => worker.terminated)).toEqual([true, true]);
  });

  it("reports the text of an error that thread threw", async () => {
    expect(await posted(new ThrownError(), "files")).toMatchObject([
      { errors: ["runner: the thread that serves the files failed: boom"] },
    ]);
  });
});
