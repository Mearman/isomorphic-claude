import { ASSERTIONS, runRemote } from "./remote.e2e.ts";
import { main } from "./report.ts";

await main({ title: "REMOTE E2E", bundle: true, assertions: ASSERTIONS, run: runRemote });
