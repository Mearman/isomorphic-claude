import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { ASSERTIONS, runChat } from "./chat.e2e.ts";

/** The exit code of a run that found a failing assertion. */
const FAILED = 1;
/** The exit code of a run that could not start for want of the built bundle: a skip is not a pass. */
const SKIPPED = 3;

const ROOT = path.resolve(import.meta.dirname, "..");
const BUNDLE = path.join(ROOT, "dist", "cli.browser.mjs");
const ASSETS = path.join(ROOT, "dist", "assets.json");
const PAGE = path.join(ROOT, "dist", "page");

if (process.argv.includes("--list")) {
  for (const name of ASSERTIONS) console.log(name);
  process.exit(0);
}

if (!existsSync(BUNDLE) || !existsSync(ASSETS)) {
  console.log(
    "E2E SKIPPED: no dist/cli.browser.mjs (build it with pnpm run build:bundle from an installed Claude Code)",
  );
  process.exit(SKIPPED);
}

if (!existsSync(PAGE)) {
  console.log("dist/page is missing: building it with vite");
  const built = spawnSync("pnpm", ["exec", "vite", "build"], { cwd: ROOT, stdio: "inherit" });
  if (built.status !== 0) {
    console.log("E2E FAIL: the page did not build");
    process.exit(FAILED);
  }
}

const outcomes = await runChat();
const seen = new Set(outcomes.map((outcome) => outcome.name));
const missing = ASSERTIONS.filter((name) => !seen.has(name));
for (const outcome of outcomes) {
  console.log(`${outcome.ok ? "PASS" : "FAIL"}  ${outcome.name}: ${outcome.detail}`);
}
for (const name of missing) console.log(`FAIL  ${name}: not reached`);
const failures = outcomes.filter((outcome) => !outcome.ok).length + missing.length;
if (failures === 0) {
  console.log(`E2E PASS (${String(outcomes.length)} of ${String(ASSERTIONS.length)} assertions)`);
} else {
  console.log(`E2E FAIL (${String(failures)} of ${String(ASSERTIONS.length)} assertions)`);
  process.exitCode = FAILED;
}
