import { ESLint } from "eslint";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "..");
const LIBRARY_FILE = path.join(ROOT, "packages/isomorphic-claude-code/src/host/protocol.ts");

/** The ids of the rules the repository's own lint configuration reports for `code` written as a file of the library. */
async function rulesReportedFor(code: string, file: string): Promise<(string | null)[]> {
  const eslint = new ESLint({ cwd: ROOT });
  const [result] = await eslint.lintText(code, { filePath: file });

  return result?.messages.map((message) => message.ruleId) ?? [];
}

describe("the library boundary", () => {
  it.each([
    ["the page", "../../../../src/page/App.tsx"],
    ["the server", "../../../../src/server/server.ts"],
    ["the CLI scripts", "../../../../src/cli/plan.ts"],
    ["the browser harness", "../../../../src/testing/browser-harness.ts"],
    ["an e2e driver", "../../../../e2e/driver.ts"],
  ])("fails a library file that imports %s", async (_name, specifier) => {
    const rules = await rulesReportedFor(
      `import "${specifier}";\nexport const probe = 1;\n`,
      LIBRARY_FILE,
    );

    expect(rules).toContain("no-restricted-imports");
  });

  it("accepts the same file when it imports within the library", async () => {
    const rules = await rulesReportedFor(
      `import { z } from "zod";\nexport const probe = z.string();\n`,
      LIBRARY_FILE,
    );

    expect(rules).not.toContain("no-restricted-imports");
  });
});
