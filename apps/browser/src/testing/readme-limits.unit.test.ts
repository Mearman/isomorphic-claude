import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";
import { bundleBrowser } from "claude-runtime/build/bundle.ts";
import { NODE_SHIMS_ROOT } from "claude-runtime/build/shims-root.ts";
import { StageError } from "claude-runtime/latest/errors.ts";
import { loadClaudeCode, type LoadSteps } from "claude-runtime/latest/orchestrator.ts";
import { run, vfsDirectory } from "node-shims/shims/child_process/test-support.ts";
import { resolveFrom } from "providers-contract/paths.ts";
import { BUNDLE_FACTS } from "../../e2e/bundle-facts/facts.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");

/** The README as one text. */
const README = readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");

/** A statement of the README that something is never done, or cannot be, with what keeps it so and a check that fails when it stops holding. */
interface ReadmeLimit {
  /** The README's own words, which the check is of. */
  readonly statement: string;
  /** What the statement rests on: a rule the project keeps by decision, or something it cannot provide. */
  readonly because: string;
  /** Asserts that the statement still holds. */
  readonly check: () => void | Promise<void>;
}

/** The files git tracks, from the repository's root. */
function trackedFiles(): readonly string[] {
  return execFileSync("git", ["ls-files", "-z"], { cwd: REPO_ROOT, encoding: "utf8" })
    .split("\0")
    .filter((file) => file !== "");
}

/** Every workflow of the repository, as text. */
function workflows(): readonly string[] {
  const directory = path.join(REPO_ROOT, ".github/workflows");

  return readdirSync(directory).map((file) => readFileSync(path.join(directory, file), "utf8"));
}

/** What CI may cache: the pinned install, the downloaded tarball and the browser. */
const CACHEABLE: readonly string[] = [
  "${{ env.CLAUDE_DIR }}",
  ".cache/npm-tarballs",
  "~/.cache/ms-playwright",
];

/** The paths the workflows' cache steps keep; a path written over several lines reads as its `|` marker, which nothing admits. */
function cachedPaths(): readonly string[] {
  return workflows()
    .flatMap((text) => text.split(/\n\s*- /u))
    .filter((step) => /uses:\s*actions\/cache(?:\/\w+)?@/u.test(step))
    .map((step) => /\n\s*path:\s*(.+)/u.exec(step)?.[1]?.trim() ?? "no path");
}

/** The source files of every app and package, tests and their helpers left out. */
function sources(directory: string): readonly string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "testing" ? [] : sources(file);

    return /(?<!\.unit\.test|\.stories|\.fixtures)\.tsx?$/u.test(entry.name) ? [file] : [];
  });
}

/** The source directory of each workspace member. */
function sourceRoots(): readonly string[] {
  return ["apps", "packages"].flatMap((group) =>
    readdirSync(path.join(REPO_ROOT, group)).map((member) =>
      path.join(REPO_ROOT, group, member, "src"),
    ),
  );
}

/** A quoted word that names a program managing virtual machines or containers, as a source that ran one would write it. */
const MACHINE_MANAGER =
  /["'`](?:docker|podman|nerdctl|colima|lima|limactl|orb|orbctl|qemu(?:-[\w-]+)?|vagrant|multipass|tart|utmctl|virsh|prlctl|VBoxManage|wsl(?:\.exe)?|firecracker)["'`]/u;

/** Steps that load a release whose smoke test refuses it, and the stages they have run, which grow as they do. */
function failingSteps(): { readonly steps: LoadSteps; readonly calls: readonly string[] } {
  const calls: string[] = [];
  const steps: LoadSteps = {
    resolve: async () => {
      calls.push("resolve");

      return Promise.resolve({ version: "2.0.0", platformPackage: "p", tarballUrl: "http://x/t" });
    },
    download: async () => {
      calls.push("download");

      return Promise.resolve(new Uint8Array(1));
    },
    build: async (_binary, release) => {
      calls.push("build");

      return Promise.resolve({ bundle: "b", assets: {}, version: release.version, missing: [] });
    },
    smoke: async () => {
      calls.push("smoke");

      return Promise.reject(new Error("the release did not start"));
    },
  };

  return { steps, calls };
}

/** The built-in modules of Node for which the bundler finds neither a shim nor a package, so a program that uses one gets a stub that throws. */
async function unprovidedBuiltins(): Promise<readonly string[]> {
  const work = mkdtempSync(path.join(tmpdir(), "readme-limits-"));
  try {
    const entry = path.join(work, "entry.ts");
    writeFileSync(entry, 'import "/$bunfs/root/cli";\n');
    const program = builtinModules
      .filter((name) => !name.startsWith("_"))
      .map((name) => (name.startsWith("node:") ? name : `node:${name}`))
      .map((name) => `require(${JSON.stringify(name)});`)
      .join("\n");
    const { missing } = await bundleBrowser({
      modules: [
        {
          name: "/$bunfs/root/cli",
          bytes: new TextEncoder().encode(program),
          loader: 1,
          format: "cjs",
        },
      ],
      shimDir: path.join(NODE_SHIMS_ROOT, "src/shims"),
      entryPoint: entry,
      packageDir: NODE_SHIMS_ROOT,
      build,
    });

    return missing;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** The README's statements of this file's kind. */
const README_LIMITS: readonly ReadmeLimit[] = [
  {
    statement:
      "the extracted modules, the built bundle and every Claude Code asset are never committed",
    because: "Anthropic's terms, kept as a rule of the project",
    check: () => {
      const built = ["apps/browser/dist/cli.browser.mjs", "extract/module.js"];
      // `check-ignore` exits with a failure when git would take any of these.
      const ignored = execFileSync("git", ["check-ignore", ...built], {
        cwd: REPO_ROOT,
        encoding: "utf8",
      });

      expect(ignored.trim().split("\n")).toEqual(built);
      expect(trackedFiles().filter((file) => /(?:^|\/)(?:dist|extract)\//u.test(file))).toEqual([]);
    },
  },
  {
    statement: "nothing built here ships, is published or is offered to anyone else",
    because: "Anthropic's terms, kept as a rule of the project",
    check: () => {
      const manifests = trackedFiles().filter((file) => path.basename(file) === "package.json");
      const publishable = manifests.filter(
        (file) => !/"private":\s*true/u.test(readFileSync(path.join(REPO_ROOT, file), "utf8")),
      );

      expect(manifests.length).toBeGreaterThan(1);
      expect(publishable).toEqual([]);
      expect(workflows().filter((text) => /npm publish|pnpm publish/u.test(text))).toEqual([]);
    },
  },
  {
    statement: "are never cached, uploaded as an artifact or printed",
    because: "Anthropic's terms, kept as a rule of the project",
    check: () => {
      expect(workflows().filter((text) => text.includes("upload-artifact"))).toEqual([]);
      expect(cachedPaths().filter((cached) => !CACHEABLE.includes(cached))).toEqual([]);
      // A fact reads the bundle's text and reports on it: what it reports holds none of that text, here a marker beside each thing a fact looks for.
      const marker = "text_of_the_bundle";
      const sought = BUNDLE_FACTS.flatMap(({ names }) => names)
        .map((name) => `let ${marker} = env.${name} + "${marker}";`)
        .join("\n");
      const reports = BUNDLE_FACTS.map(({ holds }) => holds(sought));

      expect(reports.filter((report) => report !== undefined)).not.toEqual([]);
      expect(reports.filter((report) => report?.includes(marker) === true)).toEqual([]);
    },
  },
  {
    statement: "A version that cannot be loaded is not replaced by another",
    because: "a rule of the project: the person chose the version that runs",
    check: async () => {
      const { steps, calls } = failingSteps();

      await expect(loadClaudeCode({ steps })).rejects.toThrow(StageError);
      expect(calls).toEqual(["resolve", "download", "build", "smoke"]);
    },
  },
  {
    statement: "no VM is started, managed or addressed by anything here",
    because: "a rule of the project: placing machines belongs to whatever runs the sandbox",
    check: () => {
      expect('spawn("limactl", [])').toMatch(MACHINE_MANAGER);
      const managing = sourceRoots()
        .flatMap(sources)
        .filter((file) => MACHINE_MANAGER.test(readFileSync(file, "utf8")));

      expect(managing).toEqual([]);
    },
  },
  {
    statement: "The sandbox is never a Windows machine",
    because: "a rule of the project: Windows is left unsupported by decision",
    check: () => {
      // A path that begins with a drive is read as a relative one, so no path on such a machine can be told to a provider.
      expect(resolveFrom("/work", "C:\\a.txt")).toBe("/work/C:\\a.txt");
    },
  },
  {
    statement: "there is no real shell, git, node or network",
    because:
      "the in-memory machine is the page's own files and shims: a real machine is a sandbox agent, which the machine control selects",
    check: () => {
      const base = vfsDirectory();
      const commands = [
        ["init"],
        ["clone", "https://example.com/marketplace.git", "m"],
        ["pull"],
        ["worktree", "add", "wt"],
        ["rev-parse", "--show-toplevel"],
      ];

      // Its git is a stub that answers every repository command as outside a repository.
      expect(commands.map((args) => run("git", args, base).status)).toEqual(
        commands.map(() => 128),
      );
      expect(run("git", ["status"], base).stderr).toContain("not a git repository");
    },
  },
  {
    statement:
      "A Claude Code release can use something of Node or Bun that the shims do not provide",
    because:
      "what a release uses is Anthropic's choice, known only once the release is published, and the shims cover less than all of Node",
    check: async () => {
      // When every built-in of Node has a shim or a package, read the statement again.
      expect(await unprovidedBuiltins()).not.toEqual([]);
    },
  },
];

describe("what the README says is never done or cannot be", () => {
  it.each(README_LIMITS.map((limit) => [limit.statement, limit] as const))(
    "still says, and still holds: %s",
    async (statement, limit) => {
      expect(README).toContain(statement);
      await limit.check();
    },
  );
});
