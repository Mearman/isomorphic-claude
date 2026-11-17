import { ASSERTIONS, runStorage } from "./storage.e2e.ts";
import { main } from "./report.ts";

await main({ title: "STORAGE E2E", assertions: ASSERTIONS, run: runStorage });
