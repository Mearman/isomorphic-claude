import { ASSERTIONS, runCredentials } from "./credentials.e2e.ts";
import { main } from "./report.ts";

await main({ title: "CREDENTIALS E2E", assertions: ASSERTIONS, run: runCredentials });
