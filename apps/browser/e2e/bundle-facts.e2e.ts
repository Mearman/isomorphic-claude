import { readFileSync } from "node:fs";
import path from "node:path";
import type { Outcome } from "./driver.ts";
import { BUNDLE_FACTS } from "./bundle-facts/facts.ts";

const BUNDLE = path.resolve(import.meta.dirname, "../dist/cli.browser.mjs");
const VERSION = path.resolve(import.meta.dirname, "../dist/version.json");

/** The assertions of the bundle-facts script, one per fact. */
export const ASSERTIONS: readonly string[] = BUNDLE_FACTS.map((fact) => `[bundle] ${fact.title}`);

/** Checks each fact against the bundle `pnpm run build:bundle` built, naming the version it was built from; prints nothing of the bundle. */
export async function runBundleFacts(): Promise<Outcome[]> {
  const bundle = readFileSync(BUNDLE, "utf8");
  const version: unknown = JSON.parse(readFileSync(VERSION, "utf8"));
  const built =
    typeof version === "object" && version !== null && "version" in version
      ? String(version.version)
      : "an unknown version";

  return Promise.resolve(
    BUNDLE_FACTS.map((fact) => {
      const missing = fact.holds(bundle);

      return {
        name: `[bundle] ${fact.title}`,
        ok: missing === undefined,
        detail: `${missing ?? "holds"} in Claude Code ${built} (${fact.names.join(", ")})`,
      };
    }),
  );
}
