import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const APP_ROOT = path.resolve(import.meta.dirname, "../..");
const PAGE_DIST = path.join(APP_ROOT, "dist", "page");
const STORYBOOK_DIST = path.join(APP_ROOT, "storybook-static");
const PAGES_DIST = path.join(APP_ROOT, "dist", "pages");

/** Runs a package script inside `apps/browser`, inheriting stdio and environment (including `BASE_PATH`). */
function runScript(script: string): void {
  execFileSync("pnpm", ["run", script], {
    cwd: APP_ROOT,
    env: process.env,
    stdio: "inherit",
  });
}

runScript("build:page");
runScript("build:storybook");

rmSync(PAGES_DIST, { recursive: true, force: true });
mkdirSync(PAGES_DIST, { recursive: true });
cpSync(PAGE_DIST, PAGES_DIST, { recursive: true });
cpSync(STORYBOOK_DIST, path.join(PAGES_DIST, "storybook"), { recursive: true });
// Prevent GitHub Pages from running Jekyll over generated assets.
writeFileSync(path.join(PAGES_DIST, ".nojekyll"), "");
