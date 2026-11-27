import { ASSERTIONS, runSessions } from "./sessions.e2e.ts";
import { main } from "./report.ts";

await main({ title: "SESSIONS E2E", assertions: ASSERTIONS, run: runSessions });
