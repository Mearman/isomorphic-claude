import { ASSERTIONS, runMachine } from "./machine.e2e.ts";
import { main } from "./report.ts";

await main({ title: "MACHINE E2E", assertions: ASSERTIONS, run: runMachine });
