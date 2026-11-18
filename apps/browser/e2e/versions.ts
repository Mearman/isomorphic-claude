import { ASSERTIONS, runVersions } from "./versions.e2e.ts";
import { main } from "./report.ts";

await main({ title: "VERSIONS E2E", assertions: ASSERTIONS, run: runVersions });
