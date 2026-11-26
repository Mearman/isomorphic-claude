import process from "node:process";
import { main } from "./report.ts";
import { ASSERTIONS, runTerminalEffects } from "./terminal-effects.e2e.ts";

/** How long the script may run before it stops itself, so a hang is reported by the script and its progress lines, not by the job's own time limit. */
const WATCHDOG_MS = 40 * 60_000;
setTimeout(() => {
  console.log(
    "TERMINAL EFFECTS E2E FAIL: the script ran past its watchdog; the CASE lines above show how far it got",
  );
  process.exit(1);
}, WATCHDOG_MS).unref();

await main({ title: "TERMINAL EFFECTS E2E", assertions: ASSERTIONS, run: runTerminalEffects });
