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

  it("the usage-limit recheck: a minimum of a minute, and not one below it", () => {
    const { holds } = fact("the usage-limit recheck");
    const code = (minimum: string): string =>
      `Zo(u1, { CLAUDE_CODE_RETRY_WATCHDOG_USAGE_LIMIT_RECHECK_MS: () => VP }); VP = L6.int({ min: ${minimum}, max: 108e5, digitsOnly: true });`;

    expect(holds(code("6e4"))).toBeUndefined();
    expect(holds(code("1000"))).toBe("smallest accepted value 1000");
    expect(holds("VP = L6.int({ min: 6e4 });")).toBe("smallest accepted value undefined");
  });

  it("the overloaded retry ceiling: a minimum of 32 s, and not one below it", () => {
    const { holds } = fact("the overloaded retry ceiling");
    const code = (minimum: string): string =>
      `Zo(u1, { CLAUDE_CODE_OVERLOADED_RETRY_MAX_DELAY_MS: () => RP }); RP = L6.int({ min: ${minimum}, max: 3e5, digitsOnly: true });`;

    expect(holds(code("32e3"))).toBeUndefined();
    expect(holds(code("500"))).toBe("smallest accepted value 500");
  });

  it("the stream idle timeout: every use floors it at five minutes, and one that does not fails", () => {
    const { holds } = fact("a stream idle timeout below five minutes");
    const reader =
      "function Ud() {   let e1 = s1.CLAUDE_STREAM_IDLE_TIMEOUT_MS;   if (e1 !== void 0) return e1; }";
    const raised =
      "function qh(e1) {   return Math.max(e1 ?? 0, 3e5); } function J() { return qh(Ud()); }";
    const kept =
      "kT = 3e5; function ET(e1) {   return e1 !== void 0 && e1 > kT ? Math.min(e1, 18e5) : void 0; } x = { raised: ET(Ud()) };";

    expect(holds(`${reader} ${raised} ${kept}`)).toBeUndefined();
    expect(holds(`${reader} ${raised.replace("3e5", "1e3")} ${kept}`)).toBe("floors 1000, 300000");
    expect(holds(`${reader} ${raised} ${kept} y = Number(Ud());`)).toBe(
      "floors 300000, 300000, undefined",
    );
    expect(holds(raised)).toBe("floors none found");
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

  it("the background move: two minutes, and not a shorter delay", () => {
    const { holds } = fact("a task moves to the background");
    const code = (delay: string): string =>
      `function a(e1, o2) {   return { autoBackgroundMs: !o2 && (s1.CLAUDE_AUTO_BACKGROUND_TASKS || e1?.armsMoveTimer?.() === true) ? ${delay} : void 0 }; }`;

    expect(holds(code("12e4"))).toBeUndefined();
    expect(holds(code("8e3"))).toBe("delays 8000");
    expect(holds("nothing here")).toBe("delays none found");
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
