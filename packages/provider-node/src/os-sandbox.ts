/**
 * Generic OS-level capability confinement for child processes (`sandbox-exec` Seatbelt on macOS, `bwrap` mount/network namespaces on Linux), enforcing `root`, `allowNetwork`, and optional read-only exceptions (`extraReadPaths`) at the kernel boundary.
 */
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { providerError } from "providers-contract/errors.ts";

const PROBE_TIMEOUT_MS = 5000;
const DEFAULT_PATH = "/usr/local/bin:/usr/bin:/bin";
const SEATBELT_BINARY = "/usr/bin/sandbox-exec";

/** Controls how host OS process sandboxing is applied around executed commands. */
export type OsSandboxMode = "auto" | "required" | "off";

/** Underlying kernel isolation mechanism selected for command execution. */
export type OsSandboxBackend = "seatbelt" | "bubblewrap" | "none";

/** Inputs configuring {@link createOsSandbox}. */
export interface OsSandboxOptions {
  readonly root: string;
  readonly allowNetwork: boolean;
  readonly extraReadPaths?: readonly string[];
  readonly mode?: OsSandboxMode;
  readonly pathEnv?: string;
}

/** Command wrapper produced by {@link createOsSandbox}. */
export interface OsSandbox {
  readonly backend: OsSandboxBackend;
  readonly active: boolean;
  readonly profile?: string;
  readonly probeError?: string;
  readonly wrapCommand: (
    file: string,
    args: readonly string[],
  ) => { readonly file: string; readonly args: readonly string[] };
}

function escapeSbplString(value: string): string {
  if (value.includes("\0") || value.includes("\n") || value.includes("\r")) {
    throw providerError("EINVAL", "sandbox-path", { path: value });
  }

  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function resolveExistingPaths(paths: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const raw of paths) {
    if (raw === "" || raw.includes("\0")) continue;
    const resolved = path.resolve(raw);
    unique.add(resolved);
    try {
      unique.add(realpathSync(resolved));
    } catch {
      // Keep lexical resolved path if target is not yet created.
    }
  }

  return [...unique];
}

function nodeRuntimeRoots(): string[] {
  const roots = new Set<string>();
  const addParent = (binPath: string): void => {
    const parent = path.dirname(path.dirname(binPath));
    if (parent !== "/" && parent !== ".") roots.add(parent);
  };
  addParent(process.execPath);
  try {
    addParent(realpathSync(process.execPath));
  } catch {
    // process.execPath is sufficient if realpath is unavailable
  }

  return [...roots];
}

function findBubblewrapBinary(pathEnv = DEFAULT_PATH): string | undefined {
  for (const dir of pathEnv.split(path.delimiter)) {
    if (dir === "") continue;
    const candidate = path.join(dir, "bwrap");
    if (existsSync(candidate) && !candidate.includes(`${path.sep}shims${path.sep}`)) {
      return candidate;
    }
  }

  return undefined;
}

/**
 * Generates a macOS Seatbelt SBPL profile confining all file writes to `root` (+ standard character devices), hiding user homes and shared temp directories outside `root`, and optionally denying all networking (`!allowNetwork`).
 */
export function buildSeatbeltProfile(options: Readonly<OsSandboxOptions>): string {
  const realRoot = realpathSync(options.root);
  const homeDir = os.homedir();
  const denyReadSubpaths = new Set([
    "/tmp",
    "/private/tmp",
    "/var/tmp",
    "/private/var/tmp",
    "/Users",
    "/private/var/folders",
  ]);
  if (homeDir !== "" && homeDir !== "/") {
    denyReadSubpaths.add(homeDir);
    try {
      denyReadSubpaths.add(realpathSync(homeDir));
    } catch {
      // ignore unavailable homedir
    }
  }

  const allowReadDirectives: string[] = [`(subpath ${escapeSbplString(realRoot)})`];
  for (const runtimeRoot of nodeRuntimeRoots()) {
    allowReadDirectives.push(`(subpath ${escapeSbplString(runtimeRoot)})`);
  }
  for (const extra of resolveExistingPaths(options.extraReadPaths ?? [])) {
    const isDir = (() => {
      try {
        return statSync(extra).isDirectory();
      } catch {
        return false;
      }
    })();
    allowReadDirectives.push(`(${isDir ? "subpath" : "literal"} ${escapeSbplString(extra)})`);
  }

  const denyReadClauses = [...denyReadSubpaths]
    .map((p) => `(subpath ${escapeSbplString(p)})`)
    .join(" ");

  return [
    "(version 1)",
    "(allow default)",
    ...(options.allowNetwork ? [] : ["(deny network*)"]),
    `(deny file-read-data ${denyReadClauses})`,
    "(deny file-write*)",
    `(allow file-read-data ${allowReadDirectives.join(" ")})`,
    `(allow file-write* (subpath ${escapeSbplString(realRoot)}))`,
    '(allow file-write-data (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/random") (literal "/dev/urandom") (regex #"^/dev/fd/"))',
  ].join("\n");
}

function isNestedWithin(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);

  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Builds Linux `bwrap` namespace arguments isolating filesystem writes/reads to `root` and unsharing network when `!allowNetwork`. */
export function buildBubblewrapArgs(
  options: Readonly<OsSandboxOptions>,
  file: string,
  args: readonly string[],
): string[] {
  const realRoot = realpathSync(options.root);
  const homeDir = os.homedir();
  const bwrapArgs: string[] = [
    "--ro-bind",
    "/",
    "/",
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--tmpfs",
    "/tmp",
    "--tmpfs",
    "/var/tmp",
  ];

  if (homeDir !== "" && homeDir !== "/" && homeDir !== "/tmp" && homeDir !== "/var/tmp") {
    bwrapArgs.push("--tmpfs", homeDir);
  }

  for (const runtimeRoot of nodeRuntimeRoots()) {
    if (
      existsSync(runtimeRoot) &&
      (isNestedWithin(homeDir, runtimeRoot) || isNestedWithin("/tmp", runtimeRoot))
    ) {
      bwrapArgs.push("--ro-bind", runtimeRoot, runtimeRoot);
    }
  }

  for (const extra of resolveExistingPaths(options.extraReadPaths ?? [])) {
    if (existsSync(extra) && !isNestedWithin(realRoot, extra)) {
      bwrapArgs.push("--ro-bind", extra, extra);
    }
  }

  bwrapArgs.push("--bind", realRoot, realRoot);
  if (!options.allowNetwork) {
    bwrapArgs.push("--unshare-net");
  }
  bwrapArgs.push("--die-with-parent", "--", file, ...args);

  return bwrapArgs;
}

function passthroughSandbox(probeError?: string): OsSandbox {
  return {
    backend: "none",
    active: false,
    ...(probeError === undefined ? {} : { probeError }),
    wrapCommand: (file, args) => ({ file, args }),
  };
}

function probeWrapper(
  wrapperFile: string,
  wrapperArgs: readonly string[],
  cwd: string,
): { readonly ok: boolean; readonly reason?: string } {
  const res = spawnSync(wrapperFile, [...wrapperArgs], {
    cwd,
    encoding: "utf8",
    timeout: PROBE_TIMEOUT_MS,
  });
  if (res.error !== undefined) return { ok: false, reason: res.error.message };
  if (res.status !== 0) {
    const detail = res.stderr.trim();

    return {
      ok: false,
      reason: detail === "" ? `exit status ${String(res.status)}` : detail,
    };
  }

  return { ok: true };
}

/**
 * Probes and constructs the host OS sandbox wrapper for `options`. Under `mode: "auto"` (default), falls back cleanly if unprivileged namespaces or nested sandboxing are restricted in the host container; under `"required"`, throws if OS confinement cannot execute.
 */
export function createOsSandbox(options: Readonly<OsSandboxOptions>): OsSandbox {
  const mode = options.mode ?? "auto";
  if (mode === "off") return passthroughSandbox();
  const realRoot = realpathSync(options.root);

  if (process.platform === "darwin" && existsSync(SEATBELT_BINARY)) {
    const profile = buildSeatbeltProfile({ ...options, root: realRoot });
    const probe = probeWrapper(
      SEATBELT_BINARY,
      ["-p", profile, "/bin/sh", "-c", "exit 0"],
      realRoot,
    );
    if (probe.ok) {
      return {
        backend: "seatbelt",
        active: true,
        profile,
        wrapCommand: (file, args) => ({
          file: SEATBELT_BINARY,
          args: ["-p", profile, file, ...args],
        }),
      };
    }
    if (mode === "required") {
      throw providerError(
        "ENOSYS",
        `macOS sandbox-exec probe failed: ${probe.reason ?? "unknown"}`,
      );
    }

    return passthroughSandbox(probe.reason);
  }

  if (process.platform === "linux") {
    const bwrap = findBubblewrapBinary(options.pathEnv);
    if (bwrap !== undefined) {
      const probeArgs = buildBubblewrapArgs({ ...options, root: realRoot }, "/bin/sh", [
        "-c",
        "exit 0",
      ]);
      const probe = probeWrapper(bwrap, probeArgs, realRoot);
      if (probe.ok) {
        return {
          backend: "bubblewrap",
          active: true,
          wrapCommand: (file, args) => ({
            file: bwrap,
            args: buildBubblewrapArgs({ ...options, root: realRoot }, file, args),
          }),
        };
      }
      if (mode === "required") {
        throw providerError("ENOSYS", `bubblewrap probe failed: ${probe.reason ?? "unknown"}`);
      }

      return passthroughSandbox(probe.reason);
    }
    if (mode === "required") {
      throw providerError("ENOSYS", "bubblewrap (bwrap) was not found on PATH");
    }

    return passthroughSandbox("bubblewrap (bwrap) was not found on PATH");
  }

  if (mode === "required") {
    throw providerError("ENOSYS", `OS sandboxing is unavailable on platform ${process.platform}`);
  }

  return passthroughSandbox(`unsupported platform ${process.platform}`);
}
