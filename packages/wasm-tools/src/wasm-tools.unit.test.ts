import { describe, expect, it } from "vitest";
import { createFsaProvider } from "provider-fsa/session.ts";
import { createFakeFsaVolume } from "provider-fsa/testing/fake-fsa.ts";
import { createMemoryProvider } from "provider-memory/memory-provider.ts";
import { openSession as openOpfsSession } from "provider-opfs/session.ts";
import { createFakeOpfsCluster } from "provider-opfs/testing/fake-opfs.ts";
import type { AsyncCapability, AsyncProvider } from "providers-contract/provider.ts";
import { findGitRoot, gitDiff, gitStatus } from "./git-tools.ts";
import { runEsbuildOnVfs, runQuickJsOnVfs } from "./js-esbuild-tools.ts";
import { getRipgrepWasmModule, runRipgrepWasm, runRipgrepWasmSync } from "./ripgrep-wasm.ts";
import { createWasmTools, withWasmTools } from "./toolkit.ts";

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();
const GIT_STUB_EXIT = 128;
const EXIT_NO_MATCH = 1;
const EXIT_ERROR = 2;

async function writeText(
  fs: Readonly<AsyncCapability<"fs">>,
  path: string,
  content: string,
): Promise<void> {
  const slash = path.lastIndexOf("/");
  if (slash > 0) {
    await fs.mkdir({ path: path.slice(0, slash), recursive: true });
  }
  await fs.writeFile({ path, data: ENCODER.encode(content), flag: "w" });
}

async function exerciseGitWorkflow(
  provider: Readonly<AsyncProvider>,
  repoDir: string,
): Promise<void> {
  const tools = createWasmTools({ fs: provider.fs });

  await writeText(provider.fs, `${repoDir}/hello.txt`, "line one\nline two\n");
  await writeText(provider.fs, `${repoDir}/src/app.ts`, "export const answer = 42;\n");

  const initRes = await tools.git({ cwd: repoDir, args: ["init"] });
  expect(initRes.status).toBe(0);

  await tools.git({ cwd: repoDir, args: ["config", "user.name", "Ada Lovelace"] });
  await tools.git({ cwd: repoDir, args: ["config", "user.email", "ada@example.org"] });

  const untracked = await tools.git({ cwd: repoDir, args: ["status", "--short"] });
  expect(untracked.status).toBe(0);
  expect(DECODER.decode(untracked.stdout)).toContain("hello.txt");

  const root = await findGitRoot(provider.fs, `${repoDir}/src`);
  expect(root).toBe(repoDir);

  const addRes = await tools.git({ cwd: repoDir, args: ["add", "."] });
  expect(addRes.status).toBe(0);

  const stagedDiff = await tools.git({ cwd: repoDir, args: ["diff", "--cached"] });
  expect(stagedDiff.status, DECODER.decode(stagedDiff.stderr)).toBe(0);
  expect(DECODER.decode(stagedDiff.stdout)).toContain("export const answer = 42;");

  const commit1 = await tools.git({ cwd: repoDir, args: ["commit", "-m", "initial commit"] });
  expect(commit1.status).toBe(0);

  await writeText(provider.fs, `${repoDir}/hello.txt`, "line one\nline two updated\n");
  const statusAfterEdit = await gitStatus(provider.fs, repoDir);
  expect(
    statusAfterEdit.some((entry) => entry.path === "hello.txt" && entry.worktree === "M"),
  ).toBe(true);

  const worktreeDiff = await gitDiff({ fs: provider.fs, dir: repoDir });
  expect(worktreeDiff.length).toBe(1);
  expect(worktreeDiff[0]?.patch).toContain("-line two");
  expect(worktreeDiff[0]?.patch).toContain("+line two updated");

  await tools.git({ cwd: repoDir, args: ["add", "hello.txt"] });
  const commit2 = await tools.git({ cwd: repoDir, args: ["commit", "-m", "update greeting"] });
  expect(commit2.status).toBe(0);

  const logRes = await tools.git({ cwd: repoDir, args: ["log", "--oneline"] });
  expect(logRes.status).toBe(0);
  const logText = DECODER.decode(logRes.stdout);
  expect(logText).toContain("update greeting");
  expect(logText).toContain("initial commit");

  const branchCreate = await tools.git({ cwd: repoDir, args: ["checkout", "-b", "feature/wasm"] });
  expect(branchCreate.status).toBe(0);
  const currentBranch = await tools.git({
    cwd: repoDir,
    args: ["rev-parse", "--abbrev-ref", "HEAD"],
  });
  expect(DECODER.decode(currentBranch.stdout).trim()).toBe("feature/wasm");
}

describe("wasm-tools git via isomorphic-git", () => {
  it("runs git init, status, diff, commit, log, and branch over provider-memory", async () => {
    const provider = createMemoryProvider().async;
    await exerciseGitWorkflow(provider, "/repo");
  });

  it("runs git workflow over provider-opfs", async () => {
    const cluster = createFakeOpfsCluster({ syncAccess: true });
    const provider = await openOpfsSession("wasm-git-opfs", {
      environment: cluster.environment(),
    });
    try {
      await exerciseGitWorkflow(provider, "/opfs-repo");
    } finally {
      provider.close();
    }
  });

  it("runs git workflow over provider-fsa", async () => {
    const volume = createFakeFsaVolume({ name: "wasm-git-fsa" });
    const provider = createFsaProvider(volume.handle, { id: "wasm-git-fsa" });
    try {
      await exerciseGitWorkflow(provider, "/fsa-repo");
    } finally {
      provider.close();
    }
  });
});

describe("wasm-tools compiled ripgrep-wasm", () => {
  it("runs compiled Wasm ripgrep across memory, OPFS, and FSA providers with .gitignore and json output", async () => {
    const mem = createMemoryProvider();
    const asyncMem = mem.async;
    await writeText(asyncMem.fs, "/proj/.git/HEAD", "ref: refs/heads/main\n");
    await writeText(asyncMem.fs, "/proj/.gitignore", "ignored.log\n");
    await writeText(asyncMem.fs, "/proj/ignored.log", "needle in ignored file\n");
    await writeText(asyncMem.fs, "/proj/src/main.ts", "const target = 'NeedleAlpha';\n");
    await writeText(asyncMem.fs, "/proj/README.md", "No match here\n");

    const hit = await runRipgrepWasm({
      fs: asyncMem.fs,
      syncFs: mem.fs,
      cwd: "/proj",
      args: ["-n", "-i", "needlealpha", "."],
    });
    expect(hit.status).toBe(0);
    expect(DECODER.decode(hit.stdout)).toContain("src/main.ts:1:const target = 'NeedleAlpha';");

    const ignoredCheck = await runRipgrepWasm({
      fs: asyncMem.fs,
      syncFs: mem.fs,
      cwd: "/proj",
      args: ["-i", "--json", "needle", "."],
    });
    expect(ignoredCheck.status).toBe(0);
    expect(DECODER.decode(ignoredCheck.stdout)).not.toContain("ignored.log");
    expect(DECODER.decode(ignoredCheck.stdout)).toContain('"type":"match"');
    expect(DECODER.decode(ignoredCheck.stdout)).toContain("src/main.ts");

    const miss = await runRipgrepWasm({
      fs: asyncMem.fs,
      cwd: "/proj",
      args: ["definitely-absent-token", "."],
    });
    expect(miss.status).toBe(EXIT_NO_MATCH);

    const badPath = await runRipgrepWasm({
      fs: asyncMem.fs,
      cwd: "/proj",
      args: ["needle", "does-not-exist"],
    });
    expect(badPath.status).toBe(EXIT_ERROR);

    await getRipgrepWasmModule();
    const syncRes = runRipgrepWasmSync({
      syncFs: mem.fs,
      cwd: "/proj",
      args: ["-n", "NeedleAlpha", "src"],
    });
    expect(syncRes.status).toBe(0);
    expect(DECODER.decode(syncRes.stdout)).toContain("main.ts:1:");

    const cluster = createFakeOpfsCluster({ syncAccess: true });
    const opfs = await openOpfsSession("wasm-rg-opfs", {
      environment: cluster.environment(),
    });
    try {
      await writeText(opfs.fs, "/ws/doc.txt", "opfs-signal-123\n");
      const opfsRes = await runRipgrepWasm({
        fs: opfs.fs,
        cwd: "/ws",
        args: ["-n", "opfs-signal", "."],
      });
      expect(opfsRes.status).toBe(0);
      expect(DECODER.decode(opfsRes.stdout)).toContain("doc.txt:1:opfs-signal-123");
    } finally {
      opfs.close();
    }

    const volume = createFakeFsaVolume({ name: "wasm-rg-fsa" });
    const fsa = createFsaProvider(volume.handle, { id: "wasm-rg-fsa" });
    try {
      await writeText(fsa.fs, "/local/notes.txt", "fsa-signal-456\n");
      const fsaRes = await runRipgrepWasm({
        fs: fsa.fs,
        cwd: "/local",
        args: ["-n", "fsa-signal", "."],
      });
      expect(fsaRes.status).toBe(0);
      expect(DECODER.decode(fsaRes.stdout)).toContain("notes.txt:1:fsa-signal-456");
    } finally {
      fsa.close();
    }
  });
});

describe("wasm-tools QuickJS and esbuild-wasm", () => {
  it("executes JS in QuickJS with VFS require, JSON imports, env, and error isolation", async () => {
    const mem = createMemoryProvider();
    const asyncMem = mem.async;
    await writeText(asyncMem.fs, "/app/config.json", '{"multiplier":3}');
    await writeText(
      asyncMem.fs,
      "/app/lib/math.js",
      "const cfg = require('../config.json'); exports.calc = (n) => n * cfg.multiplier;\n",
    );
    await writeText(
      asyncMem.fs,
      "/app/entry.js",
      [
        "const { calc } = require('./lib/math');",
        "console.log('result=' + calc(Number(process.argv[2] || '4')));",
        "console.log('env=' + process.env.WASM_TOKEN);",
        "console.error('diag-line');",
      ].join("\n"),
    );

    const runFile = await runQuickJsOnVfs({
      fs: asyncMem.fs,
      syncFs: mem.fs,
      file: "entry.js",
      cwd: "/app",
      env: { WASM_TOKEN: "ok-7" },
      args: ["5"],
    });
    expect(runFile.status).toBe(0);
    expect(DECODER.decode(runFile.stdout)).toContain("result=15\nenv=ok-7");
    expect(DECODER.decode(runFile.stderr)).toContain("diag-line");

    const evalRes = await runQuickJsOnVfs({
      fs: asyncMem.fs,
      code: "console.log(1 + 2)",
      cwd: "/app",
    });
    expect(evalRes.status).toBe(0);
    expect(DECODER.decode(evalRes.stdout).trim()).toBe("3");

    const badRes = await runQuickJsOnVfs({
      fs: asyncMem.fs,
      code: "throw new Error('boom-from-qjs')",
      cwd: "/app",
    });
    expect(badRes.status).toBe(1);
    expect(DECODER.decode(badRes.stderr)).toContain("boom-from-qjs");
  });

  it("bundles TypeScript modules on the VFS with esbuild-wasm and executes the bundle in QuickJS", async () => {
    const asyncMem = createMemoryProvider().async;
    await writeText(
      asyncMem.fs,
      "/bundle/helper.ts",
      "export function greet(name: string): string { return `hello ${name}`; }\n",
    );
    await writeText(
      asyncMem.fs,
      "/bundle/index.ts",
      "import { greet } from './helper';\nconsole.log(greet('isobox'));\n",
    );

    const built = await runEsbuildOnVfs({
      fs: asyncMem.fs,
      cwd: "/bundle",
      entryPoints: ["index.ts"],
      outfile: "dist/out.js",
      bundle: true,
      format: "cjs",
    });
    expect(built.warnings).toEqual([]);
    const outBytes = await asyncMem.fs.readFile({ path: "/bundle/dist/out.js" });
    expect(DECODER.decode(outBytes)).toContain("isobox");

    const execOut = await runQuickJsOnVfs({
      fs: asyncMem.fs,
      file: "/bundle/dist/out.js",
      cwd: "/bundle",
    });
    expect(execOut.status).toBe(0);
    expect(DECODER.decode(execOut.stdout).trim()).toBe("hello isobox");
  });
});

describe("withWasmTools provider wrapper", () => {
  it("intercepts git, rg, qjs, and esbuild while preserving raw provider-memory git stub (128)", async () => {
    const raw = createMemoryProvider().async;
    const wrapped = withWasmTools(raw);

    const rawGit = await raw.exec.run({
      command: { kind: "program", file: "git", args: ["status"] },
      cwd: "/",
      env: {},
      stdout: { kind: "capture" },
      stderr: { kind: "capture" },
    });
    expect(rawGit.status).toBe(GIT_STUB_EXIT);

    await writeText(wrapped.fs, "/w/file.txt", "wrapped-token\n");
    await wrapped.exec.run({
      command: { kind: "program", file: "git", args: ["init"] },
      cwd: "/w",
      env: {},
      stdout: { kind: "capture" },
      stderr: { kind: "capture" },
    });
    const rgOut = await wrapped.exec.run({
      command: { kind: "program", file: "rg", args: ["wrapped-token", "."] },
      cwd: "/w",
      env: {},
      stdout: { kind: "capture" },
      stderr: { kind: "capture" },
    });
    expect(rgOut.status, DECODER.decode(rgOut.stderr)).toBe(0);
    expect(DECODER.decode(rgOut.stdout)).toContain("wrapped-token");

    const qjsOut = await wrapped.exec.run({
      command: { kind: "program", file: "qjs", args: ["-e", "console.log('qjs-ok')"] },
      cwd: "/w",
      env: {},
      stdout: { kind: "capture" },
      stderr: { kind: "capture" },
    });
    expect(qjsOut.status).toBe(0);
    expect(DECODER.decode(qjsOut.stdout).trim()).toBe("qjs-ok");

    const shellOut = await wrapped.exec.run({
      command: { kind: "shell", line: "echo passthrough" },
      cwd: "/w",
      env: {},
      stdout: { kind: "capture" },
      stderr: { kind: "capture" },
    });
    expect(shellOut.status).toBe(0);
    expect(DECODER.decode(shellOut.stdout).trim()).toBe("passthrough");
  });
});
