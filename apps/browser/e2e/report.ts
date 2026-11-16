import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import type { Outcome } from "./driver.ts";

/** The exit code of a run that found a failing assertion. */
const FAILED = 1;
/** The exit code of a run that could not start for want of the built bundle: a skip is not a pass. */
const SKIPPED = 3;

const ROOT = path.resolve(import.meta.dirname, "..");
const BUNDLE = path.join(ROOT, "dist", "cli.browser.mjs");
const ASSETS = path.join(ROOT, "dist", "assets.json");
const VERSION = path.join(ROOT, "dist", "version.json");
const PAGE = path.join(ROOT, "dist", "page");

/** What an end-to-end script is. */
export interface Script {
  /** The word the script's last line starts with: `E2E`, `FALLBACK` or `LATEST FIXTURE`. */
  title: string;
  /** The assertions the script makes, in the order they run. `--list` prints these; a run that does not reach one reports it failed. */
  assertions: readonly string[];
  /** Runs the script in a browser and returns the outcome of each assertion. */
  run: () => Promise<Outcome[]>;
}

/** Exits with the skip code unless the build-time bundle, its assets and its version are built, and builds the page when it is missing. */
function prepare(): void {
  if (![BUNDLE, ASSETS, VERSION].every((file) => existsSync(file))) {
    console.log(
      "E2E SKIPPED: no dist/cli.browser.mjs, assets.json and version.json (build them with pnpm run build:bundle from an installed Claude Code)",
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
}

/**
 * The entry point of an end-to-end script: lists its assertions for `--list`, skips (exit 3) without the build-time bundle, runs it and prints each outcome and a last line with the title and PASS or FAIL.
 * The exit code is 0 only when every assertion was reached and held.
 * @param script - The script.
 */
export async function main(script: Script): Promise<void> {
  if (process.argv.includes("--list")) {
    for (const name of script.assertions) console.log(name);
    process.exit(0);
  }
  prepare();
  const outcomes = await script.run();
  const seen = new Set(outcomes.map((outcome) => outcome.name));
  const missing = script.assertions.filter((name) => !seen.has(name));
  for (const outcome of outcomes) {
    console.log(`${outcome.ok ? "PASS" : "FAIL"}  ${outcome.name}: ${outcome.detail}`);
  }
  for (const name of missing) console.log(`FAIL  ${name}: not reached`);
  const failures = outcomes.filter((outcome) => !outcome.ok).length + missing.length;
  if (failures === 0) {
    console.log(
      `${script.title} PASS (${String(outcomes.length)} of ${String(script.assertions.length)} assertions)`,
    );
  } else {
    console.log(
      `${script.title} FAIL (${String(failures)} of ${String(script.assertions.length)} assertions)`,
    );
    process.exit(FAILED);
  }
}
