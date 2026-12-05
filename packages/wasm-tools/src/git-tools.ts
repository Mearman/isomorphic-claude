/**
 * Real `git` implementation over any `providers-contract` file system (`provider-memory`, `provider-opfs`, `provider-fsa`, `provider-idb`) powered by `isomorphic-git`.
 */
import git from "isomorphic-git";
import type { WalkerEntry } from "isomorphic-git";
import { resolveFrom } from "providers-contract/paths.ts";
import type { AsyncCapability } from "providers-contract/provider.ts";
import { dirnamePosix, toGitFs, type GitFsClient } from "./vfs-adapter.ts";

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();
const GIT_ERROR_EXIT = 128;
const GIT_FAILURE_EXIT = 1;
const SHORT_OID_LEN = 7;
const DIFF_CONTEXT_LINES = 3;
const BINARY_PROBE_BYTES = 512;
const STAGE_BOTH_UNMERGED_OR_MODIFIED = 3;
const MS_PER_SEC_LOG = 1000;

/** Result of a `git` CLI invocation. */
export interface GitRunResult {
  readonly status: number;
  readonly stdout: Uint8Array<ArrayBuffer>;
  readonly stderr: Uint8Array<ArrayBuffer>;
}

/** One entry from `git status`. */
export interface GitStatusEntry {
  readonly path: string;
  readonly index: string;
  readonly worktree: string;
}

/** One unified diff file record from `git diff`. */
export interface GitDiffFile {
  readonly path: string;
  readonly patch: string;
}

interface DiffOp {
  readonly kind: "same" | "del" | "add";
  readonly line: string;
}

function okResult(out: string): GitRunResult {
  return { status: 0, stdout: ENCODER.encode(out), stderr: new Uint8Array(0) };
}

function errResult(err: string, status = GIT_FAILURE_EXIT): GitRunResult {
  return { status, stdout: new Uint8Array(0), stderr: ENCODER.encode(err) };
}

/** Walks up from `cwd` to locate the enclosing repository root containing `.git`. */
export async function findGitRoot(
  fs: Readonly<AsyncCapability<"fs">>,
  cwd: string,
): Promise<string | undefined> {
  const probe = async (dir: string): Promise<string | undefined> => {
    const candidate = dir === "/" ? "/.git" : `${dir}/.git`;
    try {
      const stat = await fs.stat({ path: candidate, follow: true });
      if (stat.type === "directory") return dir;
    } catch {
      // keep walking parent directories
    }
    if (dir === "/") return undefined;

    return probe(dirnamePosix(dir));
  };

  return probe(resolveFrom("/", cwd));
}

function formatMatrixCodes(
  head: number,
  workdir: number,
  stage: number,
): { readonly index: string; readonly worktree: string } {
  if (head === 0 && workdir === 2 && stage === 0) return { index: "?", worktree: "?" };
  if (head === 0 && stage === 2) {
    return {
      index: "A",
      worktree: workdir === STAGE_BOTH_UNMERGED_OR_MODIFIED ? "M" : workdir === 0 ? "D" : " ",
    };
  }
  if (head === 1 && stage === 0) {
    return { index: "D", worktree: workdir === 2 ? "?" : " " };
  }
  const index = stage === head ? " " : "M";
  const wt = workdir === stage ? " " : workdir === 0 ? "D" : "M";

  return { index, worktree: wt };
}

/** Lists changed files in the repository rooted at `dir`. */
export async function gitStatus(
  fs: Readonly<AsyncCapability<"fs">>,
  dir: string,
): Promise<GitStatusEntry[]> {
  const gitFs = toGitFs(fs);
  const matrix = await git.statusMatrix({ fs: gitFs, dir });
  const entries: GitStatusEntry[] = [];
  for (const [filepath, head, workdir, stage] of matrix) {
    if (head === 1 && workdir === 1 && stage === 1) continue;
    const codes = formatMatrixCodes(head, workdir, stage);
    entries.push({ path: filepath, index: codes.index, worktree: codes.worktree });
  }

  return entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function lcsDiffOps(oldLines: readonly string[], newLines: readonly string[]): DiffOp[] {
  const rows = oldLines.length;
  const cols = newLines.length;
  const dp: Uint32Array[] = Array.from({ length: rows + 1 }, () => new Uint32Array(cols + 1));
  for (let i = rows - 1; i >= 0; i -= 1) {
    const row = dp[i];
    const nextRow = dp[i + 1];
    if (row === undefined || nextRow === undefined) continue;
    for (let j = cols - 1; j >= 0; j -= 1) {
      if (oldLines[i] === newLines[j]) {
        row[j] = (nextRow[j + 1] ?? 0) + 1;
      } else {
        row[j] = Math.max(nextRow[j] ?? 0, row[j + 1] ?? 0);
      }
    }
  }
  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < rows && j < cols) {
    if (oldLines[i] === newLines[j]) {
      ops.push({ kind: "same", line: oldLines[i] ?? "" });
      i += 1;
      j += 1;
    } else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) {
      ops.push({ kind: "del", line: oldLines[i] ?? "" });
      i += 1;
    } else {
      ops.push({ kind: "add", line: newLines[j] ?? "" });
      j += 1;
    }
  }
  while (i < rows) {
    ops.push({ kind: "del", line: oldLines[i] ?? "" });
    i += 1;
  }
  while (j < cols) {
    ops.push({ kind: "add", line: newLines[j] ?? "" });
    j += 1;
  }

  return ops;
}

function splitLinesForDiff(text: string): string[] {
  if (text === "") return [];
  const parts = text.split("\n");
  if (parts[parts.length - 1] === "") parts.pop();

  return parts;
}

function renderUnifiedDiff(
  filepath: string,
  oldBytes: Uint8Array | undefined,
  newBytes: Uint8Array | undefined,
): string | undefined {
  const aBytes = oldBytes ?? new Uint8Array(0);
  const bBytes = newBytes ?? new Uint8Array(0);
  if (aBytes.byteLength === bBytes.byteLength && aBytes.every((b, idx) => b === bBytes[idx])) {
    return undefined;
  }
  const isBinary = (buf: Uint8Array): boolean => buf.subarray(0, BINARY_PROBE_BYTES).includes(0);
  if (isBinary(aBytes) || isBinary(bBytes)) {
    return `diff --git a/${filepath} b/${filepath}\nBinary files a/${filepath} and b/${filepath} differ\n`;
  }
  const oldLines = oldBytes === undefined ? [] : splitLinesForDiff(DECODER.decode(aBytes));
  const newLines = newBytes === undefined ? [] : splitLinesForDiff(DECODER.decode(bBytes));
  const ops = lcsDiffOps(oldLines, newLines);

  const changeIndices: number[] = [];
  for (const [idx, op] of ops.entries()) {
    if (op.kind !== "same") changeIndices.push(idx);
  }
  if (changeIndices.length === 0) return undefined;

  const hunks: string[] = [];
  let cursor = 0;
  while (cursor < changeIndices.length) {
    const firstChange = changeIndices[cursor] ?? 0;
    const startIdx = Math.max(0, firstChange - DIFF_CONTEXT_LINES);
    let endIdx = Math.min(ops.length - 1, firstChange + DIFF_CONTEXT_LINES);
    while (
      cursor + 1 < changeIndices.length &&
      (changeIndices[cursor + 1] ?? ops.length) <= endIdx + DIFF_CONTEXT_LINES + 1
    ) {
      cursor += 1;
      endIdx = Math.min(ops.length - 1, (changeIndices[cursor] ?? 0) + DIFF_CONTEXT_LINES);
    }
    cursor += 1;

    let oldLineNum = 1;
    let newLineNum = 1;
    for (let k = 0; k < startIdx; k += 1) {
      const op = ops[k];
      if (op?.kind !== "add") oldLineNum += 1;
      if (op?.kind !== "del") newLineNum += 1;
    }
    let oldCount = 0;
    let newCount = 0;
    const body: string[] = [];
    for (let k = startIdx; k <= endIdx; k += 1) {
      const op = ops[k];
      if (op === undefined) continue;
      if (op.kind === "same") {
        oldCount += 1;
        newCount += 1;
        body.push(` ${op.line}`);
      } else if (op.kind === "del") {
        oldCount += 1;
        body.push(`-${op.line}`);
      } else {
        newCount += 1;
        body.push(`+${op.line}`);
      }
    }
    const oldHeader = oldBytes === undefined ? "0,0" : `${String(oldLineNum)},${String(oldCount)}`;
    const newHeader = newBytes === undefined ? "0,0" : `${String(newLineNum)},${String(newCount)}`;
    hunks.push(`@@ -${oldHeader} +${newHeader} @@\n${body.join("\n")}\n`);
  }

  const headerLines = [`diff --git a/${filepath} b/${filepath}`];
  if (oldBytes === undefined) headerLines.push("new file mode 100644");
  if (newBytes === undefined) headerLines.push("deleted file mode 100644");
  headerLines.push(
    oldBytes === undefined ? "--- /dev/null" : `--- a/${filepath}`,
    newBytes === undefined ? "+++ /dev/null" : `+++ b/${filepath}`,
  );

  return `${headerLines.join("\n")}\n${hunks.join("")}`;
}

async function readWalkerEntry(
  entry: WalkerEntry | null,
  gitFs: Readonly<GitFsClient>,
  dir: string,
): Promise<Uint8Array | undefined> {
  if (entry === null) return undefined;
  const kind = await entry.type();
  if (kind !== "blob") return undefined;
  const content = await entry.content();
  if (content !== undefined) return content;
  const oid = await entry.oid();
  if (oid === "") return undefined;
  const { blob } = await git.readBlob({ fs: gitFs, dir, oid });

  return blob;
}

/** Computes unified diffs either for staged (`cached: true`) or unstaged working-tree changes. */
export async function gitDiff(
  options: Readonly<{
    fs: AsyncCapability<"fs">;
    dir: string;
    cached?: boolean;
    paths?: readonly string[];
  }>,
): Promise<GitDiffFile[]> {
  const gitFs = toGitFs(options.fs);
  let hasHead = false;
  if (options.cached === true) {
    try {
      await git.resolveRef({ fs: gitFs, dir: options.dir, ref: "HEAD" });
      hasHead = true;
    } catch {
      hasHead = false;
    }
  }
  const trees =
    options.cached === true
      ? hasHead
        ? [git.TREE({ ref: "HEAD" }), git.STAGE()]
        : [git.STAGE()]
      : [git.STAGE(), git.WORKDIR()];

  const filterSet =
    options.paths !== undefined && options.paths.length > 0 ? new Set(options.paths) : undefined;
  const collected: GitDiffFile[] = [];

  await git.walk({
    fs: gitFs,
    dir: options.dir,
    trees,
    map: async (filepath, [first, second]) => {
      if (filepath === ".") return;
      if (filterSet !== undefined && !filterSet.has(filepath)) return;
      if (options.cached !== true && (first === null || first === undefined)) return;
      const firstType = first === null || first === undefined ? undefined : await first.type();
      const secondType = second === null || second === undefined ? undefined : await second.type();
      if (firstType === "tree" || secondType === "tree") return;
      const oldBytes =
        options.cached === true && !hasHead
          ? undefined
          : await readWalkerEntry(first ?? null, gitFs, options.dir);
      const newBytes =
        options.cached === true && !hasHead
          ? await readWalkerEntry(first ?? null, gitFs, options.dir)
          : await readWalkerEntry(second ?? null, gitFs, options.dir);
      const patch = renderUnifiedDiff(filepath, oldBytes, newBytes);
      if (patch !== undefined) {
        collected.push({ path: filepath, patch });
      }
    },
  });

  return collected.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

async function readConfigString(
  gitFs: Readonly<GitFsClient>,
  dir: string,
  path: string,
): Promise<string | undefined> {
  try {
    const raw: unknown = await git.getConfig({ fs: gitFs, dir, path });

    return typeof raw === "string" ? raw : undefined;
  } catch {
    return undefined;
  }
}

async function resolveAuthor(
  gitFs: Readonly<GitFsClient>,
  dir: string,
  env: Readonly<Record<string, string>>,
): Promise<{ readonly name: string; readonly email: string }> {
  const [cfgName, cfgEmail] = await Promise.all([
    readConfigString(gitFs, dir, "user.name"),
    readConfigString(gitFs, dir, "user.email"),
  ]);
  const name = cfgName ?? env["GIT_AUTHOR_NAME"] ?? env["USER"] ?? "Agent";
  const email = cfgEmail ?? env["GIT_AUTHOR_EMAIL"] ?? "agent@isomorphic-claude.local";

  return { name, email };
}

function repoRelativePath(dir: string, cwd: string, target: string): string {
  const abs = resolveFrom(cwd, target);
  if (abs === dir) return ".";
  const prefix = dir === "/" ? "/" : `${dir}/`;

  return abs.startsWith(prefix) ? abs.slice(prefix.length) : target;
}

async function runInit(
  fs: Readonly<AsyncCapability<"fs">>,
  cwd: string,
  args: readonly string[],
): Promise<GitRunResult> {
  const gitFs = toGitFs(fs);
  let defaultBranch = "main";
  let targetDir = cwd;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "-b" || arg === "--initial-branch") {
      defaultBranch = args[++i] ?? defaultBranch;
    } else if (arg !== undefined && !arg.startsWith("-")) {
      targetDir = resolveFrom(cwd, arg);
    }
  }
  await fs.mkdir({ path: targetDir, recursive: true });
  await git.init({ fs: gitFs, dir: targetDir, defaultBranch });

  return okResult(
    `Initialized empty Git repository in ${targetDir === "/" ? "" : targetDir}/.git/\n`,
  );
}

async function runAdd(
  fs: Readonly<AsyncCapability<"fs">>,
  dir: string,
  cwd: string,
  args: readonly string[],
): Promise<GitRunResult> {
  const gitFs = toGitFs(fs);
  const targets = args.filter((arg) => arg !== "--" && !arg.startsWith("-"));
  if (targets.length === 0 && !args.includes("-A") && !args.includes("--all")) {
    return errResult("Nothing specified, nothing added.\n");
  }
  const addAll =
    args.includes("-A") ||
    args.includes("--all") ||
    targets.some((t) => repoRelativePath(dir, cwd, t) === ".");
  if (addAll) {
    const matrix = await git.statusMatrix({ fs: gitFs, dir });
    await Promise.all(
      matrix.map(async ([filepath, , workdir]) => {
        if (workdir === 0) await git.remove({ fs: gitFs, dir, filepath });
        else await git.add({ fs: gitFs, dir, filepath });
      }),
    );

    return okResult("");
  }

  await Promise.all(
    targets.map(async (target) => {
      const rel = repoRelativePath(dir, cwd, target);
      const abs = resolveFrom(cwd, target);
      try {
        const st = await fs.stat({ path: abs, follow: true });
        if (st.type !== "directory") {
          await git.add({ fs: gitFs, dir, filepath: rel });

          return;
        }
      } catch {
        await git.remove({ fs: gitFs, dir, filepath: rel });

        return;
      }
      const matrix = await git.statusMatrix({ fs: gitFs, dir, filepaths: [rel] });
      await Promise.all(
        matrix.map(async ([filepath, , workdir]) => {
          if (workdir === 0) await git.remove({ fs: gitFs, dir, filepath });
          else await git.add({ fs: gitFs, dir, filepath });
        }),
      );
    }),
  );

  return okResult("");
}

async function runCommit(
  fs: Readonly<AsyncCapability<"fs">>,
  dir: string,
  env: Readonly<Record<string, string>>,
  args: readonly string[],
): Promise<GitRunResult> {
  const gitFs = toGitFs(fs);
  let message: string | undefined;
  let all = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === "-m" || arg === "--message") {
      message = args[++i];
    } else if (arg.startsWith("--message=")) {
      message = arg.slice("--message=".length);
    } else if (arg === "-a" || arg === "--all") {
      all = true;
    } else if (arg === "-am") {
      all = true;
      message = args[++i];
    }
  }
  if (message === undefined || message.trim() === "") {
    return errResult("error: switch `m` requires a value\n");
  }
  if (all) {
    const matrix = await git.statusMatrix({ fs: gitFs, dir });
    await Promise.all(
      matrix
        .filter(([, head]) => head === 1)
        .map(async ([filepath, , workdir]) => {
          if (workdir === 0) await git.remove({ fs: gitFs, dir, filepath });
          else await git.add({ fs: gitFs, dir, filepath });
        }),
    );
  }
  const author = await resolveAuthor(gitFs, dir, env);
  const sha = await git.commit({ fs: gitFs, dir, message, author });
  const branch = (await git.currentBranch({ fs: gitFs, dir, fullname: false })) ?? "detached";

  return okResult(`[${branch} ${sha.slice(0, SHORT_OID_LEN)}] ${message.split("\n")[0] ?? ""}\n`);
}

async function runLog(
  fs: Readonly<AsyncCapability<"fs">>,
  dir: string,
  args: readonly string[],
): Promise<GitRunResult> {
  const gitFs = toGitFs(fs);
  let depth: number | undefined;
  const oneline = args.includes("--oneline");
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "-n" || arg === "--max-count") {
      const parsed = Number(args[++i]);
      if (Number.isInteger(parsed) && parsed > 0) depth = parsed;
    } else if (/^-[0-9]+$/u.test(arg ?? "")) {
      depth = Number((arg ?? "").slice(1));
    }
  }
  try {
    const commits = await git.log({
      fs: gitFs,
      dir,
      ...(depth === undefined ? {} : { depth }),
    });
    if (oneline) {
      return okResult(
        commits
          .map((c) => `${c.oid.slice(0, SHORT_OID_LEN)} ${c.commit.message.split("\n")[0] ?? ""}`)
          .join("\n")
          .concat(commits.length > 0 ? "\n" : ""),
      );
    }

    return okResult(
      commits
        .map((c) => {
          const date = new Date(c.commit.author.timestamp * MS_PER_SEC_LOG).toISOString();

          return `commit ${c.oid}\nAuthor: ${c.commit.author.name} <${c.commit.author.email}>\nDate:   ${date}\n\n    ${c.commit.message.trim()}\n`;
        })
        .join("\n"),
    );
  } catch (error) {
    return errResult(`${error instanceof Error ? error.message : String(error)}\n`, GIT_ERROR_EXIT);
  }
}

async function runStatus(
  fs: Readonly<AsyncCapability<"fs">>,
  dir: string,
  args: readonly string[],
): Promise<GitRunResult> {
  const gitFs = toGitFs(fs);
  const short = args.includes("--short") || args.includes("-s") || args.includes("--porcelain");
  const entries = await gitStatus(fs, dir);
  if (short) {
    return okResult(entries.map((e) => `${e.index}${e.worktree} ${e.path}\n`).join(""));
  }
  const branch = (await git.currentBranch({ fs: gitFs, dir, fullname: false })) ?? "HEAD";
  if (entries.length === 0) {
    return okResult(`On branch ${branch}\nnothing to commit, working tree clean\n`);
  }

  return okResult(
    `On branch ${branch}\n${entries.map((e) => `\t${e.index}${e.worktree} ${e.path}`).join("\n")}\n`,
  );
}

/** Dispatches a `git` CLI command (`init`, `status`, `add`, `commit`, `log`, `diff`, `branch`, `checkout`, `config`, `rev-parse`) against `fs`. */
export async function runGitCommand(
  options: Readonly<{
    fs: AsyncCapability<"fs">;
    cwd: string;
    args: readonly string[];
    env?: Readonly<Record<string, string>>;
  }>,
): Promise<GitRunResult> {
  const { fs, cwd, args, env = {} } = options;
  const sub = args[0];
  const rest = args.slice(1);
  if (sub === undefined) {
    return errResult("usage: git <command> [<args>]\n", GIT_FAILURE_EXIT);
  }
  if (sub === "init") return runInit(fs, cwd, rest);

  const dir = await findGitRoot(fs, cwd);
  if (dir === undefined) {
    return errResult(
      "fatal: not a git repository (or any of the parent directories): .git\n",
      GIT_ERROR_EXIT,
    );
  }

  const gitFs = toGitFs(fs);
  try {
    switch (sub) {
      case "status":
        return await runStatus(fs, dir, rest);
      case "add":
        return await runAdd(fs, dir, cwd, rest);
      case "commit":
        return await runCommit(fs, dir, env, rest);
      case "log":
        return await runLog(fs, dir, rest);
      case "diff": {
        const cached = rest.includes("--cached") || rest.includes("--staged");
        const paths = rest
          .filter((a) => a !== "--" && !a.startsWith("-"))
          .map((p) => repoRelativePath(dir, cwd, p));
        const diffs = await gitDiff({ fs, dir, cached, paths });

        return okResult(diffs.map((d) => d.patch).join(""));
      }
      case "branch": {
        const refName = rest.find((a) => !a.startsWith("-"));
        if (refName !== undefined) {
          await git.branch({ fs: gitFs, dir, ref: refName });

          return okResult("");
        }
        const [branches, current] = await Promise.all([
          git.listBranches({ fs: gitFs, dir }),
          git.currentBranch({ fs: gitFs, dir, fullname: false }),
        ]);

        return okResult(branches.map((b) => `${b === current ? "*" : " "} ${b}\n`).join(""));
      }
      case "checkout": {
        const create = rest.includes("-b");
        const ref = rest.find((a) => !a.startsWith("-"));
        if (ref === undefined) return errResult("error: missing branch or ref\n");
        if (create) await git.branch({ fs: gitFs, dir, ref, checkout: true });
        else await git.checkout({ fs: gitFs, dir, ref });

        return okResult("");
      }
      case "config": {
        const key = rest[0];
        const value = rest[1];
        if (key === undefined) return errResult("error: missing config key\n");
        if (value !== undefined) {
          await git.setConfig({ fs: gitFs, dir, path: key, value });

          return okResult("");
        }
        const current: unknown = await git.getConfig({ fs: gitFs, dir, path: key });

        if (current === undefined) return errResult("", GIT_FAILURE_EXIT);
        if (
          typeof current === "string" ||
          typeof current === "number" ||
          typeof current === "boolean"
        ) {
          return okResult(`${String(current)}\n`);
        }

        return okResult(`${JSON.stringify(current)}\n`);
      }
      case "rev-parse": {
        if (rest.includes("--show-toplevel")) return okResult(`${dir}\n`);
        if (rest.includes("--abbrev-ref")) {
          const branch = (await git.currentBranch({ fs: gitFs, dir, fullname: false })) ?? "HEAD";

          return okResult(`${branch}\n`);
        }
        const ref = rest[0] ?? "HEAD";
        const oid = await git.resolveRef({ fs: gitFs, dir, ref });

        return okResult(`${oid}\n`);
      }
      default:
        return errResult(`git: '${sub}' is not implemented in wasm-tools.\n`, GIT_FAILURE_EXIT);
    }
  } catch (error) {
    return errResult(
      `${error instanceof Error ? error.message : String(error)}\n`,
      GIT_FAILURE_EXIT,
    );
  }
}
