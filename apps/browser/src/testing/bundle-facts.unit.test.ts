import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { manifestSchema } from "claude-runtime/docs-coverage/coverage.ts";
import { BUNDLE_FACTS } from "../../e2e/bundle-facts/facts.ts";

/** The facts file's path in the repository, which a manifest entry names as its test. */
const FACTS_FILE = "apps/browser/e2e/bundle-facts/facts.ts";

const manifest = manifestSchema.parse(
  JSON.parse(
    readFileSync(
      path.resolve(
        import.meta.dirname,
        "../../../../packages/claude-runtime/env-vars-coverage.json",
      ),
      "utf8",
    ),
  ),
);

/** The fact with this title. */
function fact(title: string): (typeof BUNDLE_FACTS)[number] {
  const found = BUNDLE_FACTS.find((each) => each.title.startsWith(title));
  if (found === undefined) throw new Error(`no fact titled ${title}`);

  return found;
}

/** A list of known names, as minified code writes one, holding `names` between two others. */
function knownList(...names: readonly string[]): string {
  return `var known = ["OTHER_A", ${names.map((name) => `"${name}"`).join(", ")}, "OTHER_B"];`;
}

/**
 * Text written here in the shape of minified code, standing in for the bundle: each fact is shown to hold on one text and to fail on the same text with the one change that would make its recorded reason untrue.
 */
describe("each bundle fact holds on code shaped as the reason says and fails when the code changes", () => {
  it("the removed names: listed only, and read once one is read", () => {
    const { holds, names } = fact("the CLI reads the removed names nowhere");
    const listed = knownList(...names);

    expect(holds(listed)).toBeUndefined();
    expect(holds(`${listed} let x = s1.TASK_MAX_OUTPUT_LENGTH;`)).toContain(
      "TASK_MAX_OUTPUT_LENGTH",
    );
    expect(holds(`${listed} Zo(u1, { TASK_MAX_OUTPUT_LENGTH: () => Ab });`)).toContain(
      "TASK_MAX_OUTPUT_LENGTH",
    );
    expect(holds(`${listed} let x = process.env["CLAUDE_CODE_CONNECT_TIMEOUT_MS"];`)).toContain(
      "CLAUDE_CODE_CONNECT_TIMEOUT_MS",
    );
  });

  it("the MCP client secret: read at the prompt only, and not read anywhere else", () => {
    const { holds } = fact("the CLI reads the MCP client secret");
    const prompt =
      'async function O() {   let e1 = process.env.MCP_CLIENT_SECRET;   if (e1) return e1;   if (!process.stdin.isTTY) throw Error("No TTY available to prompt for client secret. Set MCP_CLIENT_SECRET env var instead."); }';

    expect(holds(prompt)).toBeUndefined();
    expect(holds(`${prompt} let s = process.env.MCP_CLIENT_SECRET ?? "";`)).toBe(
      "1 of 2 reads are at the prompt",
    );
    expect(holds("nothing here")).toBe("0 of 0 reads are at the prompt");
  });
});

describe("the bundle facts and the manifest", () => {
  it("checks exactly the unsupported names whose entry names the facts file as its test", () => {
    const listed = BUNDLE_FACTS.flatMap((each) => each.names).sort();
    const pointing = [...Object.entries(manifest.envVars), ...Object.entries(manifest.flags)]
      .filter(([, entry]) => entry.status === "unsupported" && entry.test === FACTS_FILE)
      .map(([name]) => name)
      .sort();

    expect(listed).toEqual(pointing);
  });
});
