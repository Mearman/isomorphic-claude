import { readFileSync } from "node:fs";
import path from "node:path";
import type { Outcome } from "./driver.ts";
import { KNOWN_INERT, KNOWN_MISSING, UNSUPPORTED } from "./expected-calls.ts";
import { runRemote } from "./remote.e2e.ts";

/** The modules whose calls are audited. */
const MODULES = ["fs", "fs/promises", "child_process", "os", "process"] as const;

const BUNDLE = path.resolve(import.meta.dirname, "..", "dist", "cli.browser.mjs");

/** The shim file each audited module is served from, under the node-shims package. */
const SHIM_FILES: Readonly<Record<string, string>> = {
  fs: "fs.ts",
  "fs/promises": "fs-promises.ts",
  child_process: "child_process.ts",
  os: "os.ts",
  process: "process.ts",
};

/**
 * The namespace variables the bundle makes of an audited module (`import_fs2`, `import_node_child_process`), followed by the member the code names. `fs.promises.x` is `fs/promises`'s `x`.
 */
const NAMESPACE =
  /import_(?:node_)?(fs_promises|promises|fs|child_process|os|process)\d*\.(promises\.)?([A-Za-z_$][\w$]*)/g;

/** The members of Node's `fs.promises` (and `fs/promises`): a member of a namespace variable the bundle calls `promises` belongs to `fs/promises` only if it is one of these, as `stream/promises` and `timers/promises` have variables of the same name. */
const FS_PROMISES = new Set([
  "access",
  "appendFile",
  "chmod",
  "chown",
  "constants",
  "copyFile",
  "cp",
  "lchmod",
  "lchown",
  "link",
  "lstat",
  "lutimes",
  "mkdir",
  "mkdtemp",
  "open",
  "opendir",
  "readFile",
  "readdir",
  "readlink",
  "realpath",
  "rename",
  "rm",
  "rmdir",
  "stat",
  "statfs",
  "symlink",
  "truncate",
  "unlink",
  "utimes",
  "watch",
  "writeFile",
]);

/** The assertions of the audit of calls, in the order they run. `--list` prints these; a run that does not reach one reports it failed. */
export const ASSERTIONS: readonly string[] = [
  "[calls-recorded] the CLI session completed, and its calls and the bundle's uses of the audited modules were recorded",
  "[no-missing-calls] the CLI uses no member the shims lack, and none that does nothing, beyond the lists in expected-calls.ts",
  "[calls-lists-current] every entry of expected-calls.ts is still used by the CLI",
];

/** The members of each audited module the bundle's code names, as `module.member`: what a scan of its text finds, whichever way the code is reached at run time. */
export function membersUsed(bundle: string): Set<string> {
  const used = new Set<string>();
  for (const match of bundle.matchAll(NAMESPACE)) {
    const [, name = "", nested, member = ""] = match;
    if (member === "default") continue;
    const isPromises = nested !== undefined || name.endsWith("promises");
    if (isPromises && !FS_PROMISES.has(member)) continue;
    used.add(`${isPromises ? "fs/promises" : name}.${member}`);
  }

  return used;
}

/** The member name of a record such as `fs.readFileSync`, `fs/promises.readFile!` or `fs.watch~`. */
function nameOf(call: string): string {
  return call.endsWith("!") || call.endsWith("~") ? call.slice(0, -1) : call;
}

/** What a shim module provides, merged the way the bundle sees it (the named exports under the default export's), and which of its members do nothing yet. */
async function provided(module: string): Promise<{ members: Set<string>; inert: Set<string> }> {
  const file = SHIM_FILES[module];
  if (file === undefined) return { members: new Set(), inert: new Set() };
  const loaded: unknown = await import(`node-shims/shims/${file}`);
  const namespace: Record<string, unknown> =
    typeof loaded === "object" && loaded !== null ? Object.fromEntries(Object.entries(loaded)) : {};
  const fallback = namespace["default"];
  const merged: Record<string, unknown> = {
    ...namespace,
    ...(typeof fallback === "object" && fallback !== null ? fallback : {}),
  };
  const inert = Object.entries(merged)
    .filter(([, value]) => typeof value === "function" && Reflect.get(value, "inert") === true)
    .map(([key]) => key);

  return { members: new Set(Object.keys(merged)), inert: new Set(inert) };
}

/**
 * Runs the scripted CLI session of `e2e:remote` with the shimmed modules recording what the CLI calls, scans the bundle for the members it names, and compares both with what the shims provide. Returns the outcome of each assertion.
 */
export async function runCalls(): Promise<Outcome[]> {
  let recorded: readonly string[] = [];
  const session = await runRemote({
    onCalls: (calls) => {
      recorded = calls;
    },
  });
  const used = membersUsed(readFileSync(BUNDLE, "utf8"));
  const shims = new Map(
    await Promise.all(MODULES.map(async (module) => [module, await provided(module)] as const)),
  );
  const outcomes: Outcome[] = [];
  const check = (name: string, ok: boolean, detail: string): void => {
    outcomes.push({ name, ok, detail });
  };

  const sessionFailed = session.filter((outcome) => !outcome.ok).map((outcome) => outcome.name);
  const perModule = MODULES.map(
    (module) =>
      [
        module,
        recorded.filter((call) => nameOf(call).startsWith(`${module}.`)).length,
        [...used].filter((member) => member.startsWith(`${module}.`)).length,
      ] as const,
  );
  check(
    ASSERTIONS[0] ?? "",
    sessionFailed.length === 0 &&
      perModule.every(([module, calls, uses]) => module === "fs/promises" || calls + uses > 0),
    `calls/uses: ${perModule.map(([module, calls, uses]) => `${module} ${String(calls)}/${String(uses)}`).join(", ")}; session failures: ${sessionFailed.join("; ") || "none"}`,
  );

  const missing = new Set<string>();
  const inert = new Set<string>();
  for (const member of used) {
    const owner = MODULES.filter((candidate) => member.startsWith(`${candidate}.`)).sort(
      (a, b) => b.length - a.length,
    )[0];
    if (owner === undefined || owner === "process") continue;
    const shim = shims.get(owner);
    const name = member.slice(owner.length + 1);
    if (shim === undefined) continue;
    if (!shim.members.has(name)) missing.add(member);
    else if (shim.inert.has(name)) inert.add(member);
  }
  for (const call of recorded) {
    if (call.endsWith("!")) missing.add(nameOf(call));
    if (call.endsWith("~")) inert.add(nameOf(call));
  }
  const unexplained = [
    ...[...missing].filter((member) => !(member in UNSUPPORTED) && !(member in KNOWN_MISSING)),
    ...[...inert].filter((member) => !(member in KNOWN_INERT)),
  ];
  check(
    ASSERTIONS[1] ?? "",
    unexplained.length === 0,
    unexplained.length === 0
      ? `missing but listed: ${[...missing].join(", ") || "none"}; inert and listed: ${[...inert].join(", ") || "none"}`
      : `the shims lack or only stub: ${unexplained.join(", ")}`,
  );

  const stale = [
    ...Object.keys(UNSUPPORTED),
    ...Object.keys(KNOWN_MISSING),
    ...Object.keys(KNOWN_INERT),
  ].filter((entry) => !missing.has(entry) && !inert.has(entry));
  check(
    ASSERTIONS[2] ?? "",
    stale.length === 0,
    stale.length === 0 ? "every entry is used" : `no longer used: ${stale.join(", ")}`,
  );
  console.log(`CALLS ${String(recorded.length)}: ${recorded.join(" ")}`);
  console.log(`USES ${String(used.size)}: ${[...used].sort().join(" ")}`);

  return outcomes;
}
