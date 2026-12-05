import { ESLint } from "eslint";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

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
    [
      "a provider imports another provider: the unkernel provider imports the memory provider",
      "packages/provider-unkernel/src/unkernel-provider.ts",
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

  it.each([
    ["providers-contract", "packages/providers-contract/src/provider.ts", "../../../"],
    ["provider-memory", "packages/provider-memory/src/memory-provider.ts", "../../../"],
    ["provider-opfs", "packages/provider-opfs/src/session.ts", "../../../"],
    ["provider-fsa", "packages/provider-fsa/src/session.ts", "../../../"],
    ["provider-unkernel", "packages/provider-unkernel/src/unkernel-provider.ts", "../../../"],
    ["wasm-tools", "packages/wasm-tools/src/toolkit.ts", "../../../"],
    ["preview-sandbox", "packages/preview-sandbox/src/sandbox.ts", "../../../"],
    ["isobox", "packages/isobox/src/isobox.ts", "../../../"],
    ["node-shims", "packages/node-shims/src/shims/provider.ts", "../../../../"],
    ["apps/sandbox-agent", "apps/sandbox-agent/src/agent.ts", "../../../"],
  ])(
    "forbids %s from importing claude-runtime or apps/browser",
    async (_name, relativeFile, toRoot) => {
      const target = path.join(ROOT, relativeFile);
      const allRules = await Promise.all(
        [
          "claude-runtime/host/protocol.ts",
          `${toRoot}packages/claude-runtime/src/host/protocol.ts`,
          "claude-browser/src/page/App.tsx",
          `${toRoot}apps/browser/src/page/App.tsx`,
        ].map(async (specifier) =>
          rulesReportedFor(`import "${specifier}";\nexport const probe = 1;\n`, target),
        ),
      );
      for (const rules of allRules) {
        expect(rules).toContain("no-restricted-imports");
      }
    },
  );

  it("keeps extractable package manifests private, clean, and free of runtime/app deps", () => {
    const manifestSchema = z.object({
      name: z.string(),
      private: z.literal(true),
      license: z.never().optional(),
      exports: z.record(z.string(), z.string()).optional(),
      dependencies: z.record(z.string(), z.string()).optional(),
      peerDependencies: z.record(z.string(), z.string()).optional(),
    });
    const dirs = [
      "packages/providers-contract",
      "packages/node-shims",
      "packages/wasm-tools",
      "packages/preview-sandbox",
      "packages/isobox",
      "apps/sandbox-agent",
      ...readdirSync(path.join(ROOT, "packages"))
        .filter((name) => name.startsWith("provider-"))
        .map((name) => path.join("packages", name)),
    ].filter((relative) => existsSync(path.join(ROOT, relative, "package.json")));

    for (const relative of dirs) {
      const parsed = manifestSchema.parse(
        JSON.parse(readFileSync(path.join(ROOT, relative, "package.json"), "utf8")),
      );
      const deps = Object.keys(parsed.dependencies ?? {});
      expect(deps).not.toContain("claude-runtime");
      expect(deps).not.toContain("claude-browser");
      if (relative.startsWith("packages/")) {
        expect(parsed.exports?.["./*"]).toBe("./src/*");
      }
    }
  });

  it("keeps GPL-2.0 unkernel optional and strictly dynamically loaded behind isobox and provider-unkernel", () => {
    const unkernelManifest: unknown = JSON.parse(
      readFileSync(path.join(ROOT, "packages/provider-unkernel/package.json"), "utf8"),
    );
    const isoboxManifest: unknown = JSON.parse(
      readFileSync(path.join(ROOT, "packages/isobox/package.json"), "utf8"),
    );
    const manifestSchema = z.object({
      dependencies: z.record(z.string(), z.string()).optional(),
      peerDependenciesMeta: z
        .record(z.string(), z.object({ optional: z.literal(true) }))
        .optional(),
    });
    const parsedUnkernel = manifestSchema.parse(unkernelManifest);
    const parsedIsobox = manifestSchema.parse(isoboxManifest);
    expect(parsedUnkernel.dependencies?.["unkernel"]).toBeUndefined();
    expect(parsedUnkernel.peerDependenciesMeta?.["unkernel"]?.optional).toBe(true);
    expect(parsedIsobox.dependencies?.["provider-unkernel"]).toBeUndefined();
    expect(parsedIsobox.peerDependenciesMeta?.["provider-unkernel"]?.optional).toBe(true);

    const isoboxSource = readFileSync(path.join(ROOT, "packages/isobox/src/isobox.ts"), "utf8");
    const unkernelSupport = readFileSync(
      path.join(ROOT, "packages/provider-unkernel/src/support.ts"),
      "utf8",
    );
    expect(isoboxSource).not.toMatch(/^\s*import\s+(?!type\b).*["'](?:provider-)?unkernel/mu);
    expect(unkernelSupport).not.toMatch(/^\s*import\s+(?!type\b).*["']unkernel/mu);
  });
});
