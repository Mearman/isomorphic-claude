import { ASSERTIONS, runFallback } from "./fallback.e2e.ts";
import { main } from "./report.ts";

await main({ title: "FALLBACK", assertions: ASSERTIONS, run: runFallback });
