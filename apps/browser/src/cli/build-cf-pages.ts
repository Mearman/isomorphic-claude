import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { build } from "esbuild";
import { RELAY_HEADER, RELAY_MODE_REMOTE, RELAY_PREFIX } from "claude-runtime/host/relay.ts";
import { ISOLATION_HEADERS } from "../server/isolation.ts";

const APP_ROOT = path.resolve(import.meta.dirname, "../..");
const PAGE_DIST = path.join(APP_ROOT, "dist", "page");
const STORYBOOK_DIST = path.join(APP_ROOT, "storybook-static");
const CF_PAGES_DIST = path.join(APP_ROOT, "dist", "cf-pages");
const RELAY_WORKER_ENTRY = path.join(APP_ROOT, "src", "cloudflare", "relay-worker.ts");
const JSON_INDENT = 2;
const ROUTES_VERSION = 1;

/** Runs a package script inside `apps/browser` rooted at `/` for Cloudflare Pages. */
function runScript(script: string): void {
  execFileSync("pnpm", ["run", script], {
    cwd: APP_ROOT,
    env: { ...process.env, BASE_PATH: "/" },
    stdio: "inherit",
  });
}

/** Formats Cloudflare Pages `_headers` rules so static assets carry isolation and remote relay headers. */
function buildHeadersFile(): string {
  const isolationLines = Object.entries(ISOLATION_HEADERS).map(
    ([name, value]) => `  ${name}: ${value}`,
  );

  return [
    "/*",
    ...isolationLines,
    `  ${RELAY_HEADER}: ${RELAY_MODE_REMOTE}`,
    "",
    "/app-version.json",
    "  cache-control: no-store",
    "",
  ].join("\n");
}

/** Formats Cloudflare Pages `_routes.json` so only `/relay` invokes `_worker.js` and static assets remain pure CDN hits. */
function buildRoutesFile(): string {
  return `${JSON.stringify({ version: ROUTES_VERSION, include: [RELAY_PREFIX, `${RELAY_PREFIX}/*`], exclude: [] }, null, JSON_INDENT)}\n`;
}

runScript("build:page");
runScript("build:storybook");

rmSync(CF_PAGES_DIST, { recursive: true, force: true });
mkdirSync(CF_PAGES_DIST, { recursive: true });
cpSync(PAGE_DIST, CF_PAGES_DIST, { recursive: true });
cpSync(STORYBOOK_DIST, path.join(CF_PAGES_DIST, "storybook"), { recursive: true });

await build({
  entryPoints: [RELAY_WORKER_ENTRY],
  outfile: path.join(CF_PAGES_DIST, "_worker.js"),
  bundle: true,
  format: "esm",
  platform: "neutral",
  target: "es2023",
  conditions: ["worker", "browser", "import"],
  mainFields: ["module", "main"],
});

writeFileSync(path.join(CF_PAGES_DIST, "_headers"), buildHeadersFile(), "utf8");
writeFileSync(path.join(CF_PAGES_DIST, "_routes.json"), buildRoutesFile(), "utf8");
