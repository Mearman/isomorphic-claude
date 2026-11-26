import { ASSERTIONS, runBundleFacts } from "./bundle-facts.e2e.ts";
import { main } from "./report.ts";

await main({
  title: "BUNDLE FACTS E2E",
  bundle: true,
  assertions: ASSERTIONS,
  run: runBundleFacts,
});
