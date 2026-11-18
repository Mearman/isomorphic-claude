import { ASSERTIONS, runCalls } from "./calls.e2e.ts";
import { main } from "./report.ts";

await main({ title: "CALLS E2E", bundle: true, assertions: ASSERTIONS, run: runCalls });
