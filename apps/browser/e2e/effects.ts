import process from "node:process";
import { ASSERTIONS, runEffects } from "./effects.e2e.ts";
import { main } from "./report.ts";

/** How long the script may run before it stops itself, so a hang is reported by the script and its progress lines, not by the job's own time limit. */
const WATCHDOG_MS = 38 * 60_000;
setTimeout(() => {
  console.log(
    "EFFECTS E2E FAIL: the script ran past its watchdog; the CASE lines above show how far it got",
  );
  process.exit(1);
}, WATCHDOG_MS).unref();

await main({ title: "EFFECTS E2E", assertions: ASSERTIONS, run: runEffects });
