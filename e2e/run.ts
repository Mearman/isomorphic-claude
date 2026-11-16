import { ASSERTIONS, runChat } from "./chat.e2e.ts";
import { main } from "./report.ts";

await main({ title: "E2E", assertions: ASSERTIONS, run: runChat });
