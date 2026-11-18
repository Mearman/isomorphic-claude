import { ESLint } from "eslint";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const LIBRARY_FILE = path.join(ROOT, "packages/claude-runtime/src/host/protocol.ts");

/** One instance for the whole file: the first lint of a type-aware configuration builds the TypeScript program, which later lints reuse. */
const eslint = new ESLint({ cwd: ROOT });

/** The most the first lint may take: it builds the program for the whole repository, so on a loaded machine it is far slower than every later one. */
const FIRST_LINT_TIMEOUT_MS = 180_000;

beforeAll(async () => {
  await eslint.lintText("export const warm = 1;\n", { filePath: LIBRARY_FILE });
}, FIRST_LINT_TIMEOUT_MS);

/** The ids of the rules the repository's own lint configuration reports for `code` written as a file of a package. */
async function rulesReportedFor(code: string, file: string): Promise<(string | null)[]> {
  const [result] = await eslint.lintText(code, { filePath: file });

  return result?.messages.map((message) => message.ruleId) ?? [];
}

describe("the package boundary", () => {
  it.each([
    ["the page", "../../../../apps/browser/src/page/App.tsx"],
    ["the server", "../../../../apps/browser/src/server/server.ts"],
    ["the CLI scripts", "../../../../apps/browser/src/cli/plan.ts"],
    ["an e2e driver", "../../../../apps/browser/e2e/driver.ts"],
    ["the app by package name", "claude-browser/src/page/App.tsx"],
  ])("fails a package file that imports %s", async (_name, specifier) => {
    const rules = await rulesReportedFor(
      `import "${specifier}";\nexport const probe = 1;\n`,
      LIBRARY_FILE,
    );

    expect(rules).toContain("no-restricted-imports");
  });

  it("accepts the same file when it imports another package", async () => {
    const rules = await rulesReportedFor(
      `import { z } from "zod";\nexport const probe = z.string();\n`,
      LIBRARY_FILE,
    );

    expect(rules).not.toContain("no-restricted-imports");
  });

  it.each([
    [
      "a provider imports another provider: the memory provider imports the node provider",
      "packages/provider-memory/src/memory-provider.ts",
      'import "provider-node/node-provider.ts";',
    ],
    [
      "a provider imports another provider: the remote provider imports the memory provider",
      "packages/provider-remote/src/client.ts",
      'import "provider-memory/memory-provider.ts";',
    ],
  ])("fails when %s", async (_name, file, code) => {
    const rules = await rulesReportedFor(
      `${code}\nexport const probe = 1;\n`,
      path.join(ROOT, file),
    );

    expect(rules).toContain("no-restricted-imports");
  });

  it("lets a provider's test compose providers", async () => {
    const rules = await rulesReportedFor(
      'import "provider-memory/memory-provider.ts";\nexport const probe = 1;\n',
      path.join(ROOT, "packages/provider-remote/src/remote.unit.test.ts"),
    );

    expect(rules).not.toContain("no-restricted-imports");
  });
});
