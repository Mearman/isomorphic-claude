import { ASSERTIONS, runTerminal } from "./terminal.e2e.ts";
import { main } from "./report.ts";

await main({ title: "TERMINAL E2E", assertions: ASSERTIONS, run: runTerminal });
