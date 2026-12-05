import type { Loaded } from "../latest/orchestrator.ts";
import { printedVersion } from "../latest/smoke.ts";
import type { SmokeRun } from "../latest/smoke.ts";
import { frameMessageSchema } from "./protocol.ts";
import { buildSmokeScenario } from "./scenario.ts";

/** The runner frame's HTML file name, served beside the page. */
const RUNNER_FILE = "runner.html";

/**
 * The runner frame's URL under `base` (Vite's `BASE_URL` by default): `/runner.html` at the site root, `/isomorphic-claude/runner.html` under a project path, or `./runner.html` when `base` is relative or empty.
 * @param base - The base URL the page is served under.
 */
export function runnerUrl(base: string = import.meta.env.BASE_URL): string {
  if (base === "") return `./${RUNNER_FILE}`;

  return `${base.endsWith("/") ? base : `${base}/`}${RUNNER_FILE}`;
}

/**
 * The smoke run of a candidate bundle: boots it in a throwaway runner frame with the given arguments and resolves with the exit code and standard output of the process it ran, or with exit 0 as soon as the process has printed a version.
 * The frame is added to the page's body and removed, and the bundle's blob URL revoked, when the process ends, the signal aborts or the run fails.
 * @param candidate - The bundle and assets to boot.
 * @returns The `SmokeRun` for `smokeTest`. It rejects when the process did not exit (the bundle threw while loading or the frame's time limit passed), naming the first error the frame reported.
 */
export function createSmokeRun(candidate: Loaded): SmokeRun {
  return async (args, { signal }) =>
    new Promise((resolve, reject) => {
      const bundleUrl = URL.createObjectURL(
        new Blob([candidate.bundle], { type: "text/javascript" }),
      );
      const frame = document.createElement("iframe");
      frame.hidden = true;
      frame.title = "Claude Code smoke test";
      const cleanups: (() => void)[] = [
        () => {
          frame.remove();
        },
        () => {
          URL.revokeObjectURL(bundleUrl);
        },
      ];
      const finish = (settle: () => void): void => {
        for (const cleanup of cleanups) cleanup();
        settle();
      };
      const onMessage = (event: MessageEvent<unknown>): void => {
        if (event.source !== frame.contentWindow) return;
        const message = frameMessageSchema.safeParse(event.data);
        // A smoke run has no terminal or external browser opener.
        if (!message.success || message.data.type === "tty" || message.data.type === "open-url") {
          return;
        }
        if (message.data.type === "progress") {
          // The real CLI prints its version and returns from `main` without calling `process.exit`, and a browser has no empty event loop to end the process, so the version on standard output is the end of the run: a process that has printed it and not failed has exited cleanly.
          const { stdout } = message.data.out;
          if (printedVersion(stdout) !== undefined)
            finish(() => {
              resolve({ exit: 0, stdout });
            });

          return;
        }
        const { exit, out, errors } = message.data;
        finish(() => {
          if (exit === null) {
            reject(
              new Error(
                `the bundle did not exit${errors[0] === undefined ? "" : `: ${errors[0]}`}`,
              ),
            );
          } else {
            resolve({ exit, stdout: out.stdout });
          }
        });
      };
      const onAbort = (): void => {
        finish(() => {
          reject(new DOMException("the smoke test was aborted", "AbortError"));
        });
      };
      // The frame's script reads the scenario through `window.parent` when it loads, which is after this task.
      window.__SCENARIO = buildSmokeScenario({
        args,
        bundleUrl,
        assets: candidate.assets,
        ...(candidate.binaryAssets === undefined ? {} : { binaryAssets: candidate.binaryAssets }),
      });
      window.addEventListener("message", onMessage);
      cleanups.push(() => {
        window.removeEventListener("message", onMessage);
      });
      signal.addEventListener("abort", onAbort, { once: true });
      cleanups.push(() => {
        signal.removeEventListener("abort", onAbort);
      });
      frame.src = runnerUrl();
      document.body.append(frame);
    });
}
