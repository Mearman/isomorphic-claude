import { ASSERTIONS, runRemoteEffects } from "./remote-effects.e2e.ts";
import { main } from "./report.ts";

await main({
  title: "REMOTE EFFECTS E2E",
  bundle: true,
  assertions: ASSERTIONS,
  run: runRemoteEffects,
});
