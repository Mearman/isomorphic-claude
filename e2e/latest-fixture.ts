import { ASSERTIONS, runLatestFixture } from "./latest-fixture.e2e.ts";
import { main } from "./report.ts";

await main({ title: "LATEST FIXTURE", assertions: ASSERTIONS, run: runLatestFixture });
