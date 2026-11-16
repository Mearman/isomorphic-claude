import { ASSERTIONS, runLatestReal } from "./latest-real.e2e.ts";
import { main } from "./report.ts";

await main({ title: "LATEST REAL", assertions: ASSERTIONS, run: runLatestReal });
