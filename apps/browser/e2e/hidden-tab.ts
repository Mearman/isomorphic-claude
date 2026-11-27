import { ASSERTIONS, runHiddenTab } from "./hidden-tab.e2e.ts";
import { main } from "./report.ts";

await main({ title: "HIDDEN TAB E2E", assertions: ASSERTIONS, run: runHiddenTab });
