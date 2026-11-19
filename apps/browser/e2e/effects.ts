import { ASSERTIONS, runEffects } from "./effects.e2e.ts";
import { main } from "./report.ts";

await main({ title: "EFFECTS E2E", assertions: ASSERTIONS, run: runEffects });
