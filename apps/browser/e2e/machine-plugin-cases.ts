/**
 * The machine cases of the plugin settings: each acts while the CLI clones a marketplace with the machine's real git and installs a plugin from it, which the machine in memory cannot.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { MachineCase, MachineConditions, MachineDirs, MachineView } from "./machine-cases.ts";
import { bash, machineText, PRINT_RUN, script, steps } from "./machine-support.ts";

/** The name of the plugin the marketplace of {@link marketplace} offers. */
const PROBE_PLUGIN = "probe-plugin";

/** Writes a plugin marketplace as a git repository under the machine's root, and project settings that enable its plugin, so the CLI has to clone the marketplace and install the plugin before the plugin's skill exists. */
function buildMarketplace(
  dirs: Readonly<MachineDirs>,
  source: (repository: string) => Readonly<Record<string, string>>,
): string {
  const repository = path.join(dirs.root, "market");
  const skill = path.join(repository, "plugins", PROBE_PLUGIN, "skills", "probe-skill");
  mkdirSync(skill, { recursive: true });
  mkdirSync(path.join(repository, ".claude-plugin"), { recursive: true });
  mkdirSync(path.join(repository, "plugins", PROBE_PLUGIN, ".claude-plugin"), { recursive: true });
  writeFileSync(
    path.join(repository, ".claude-plugin", "marketplace.json"),
    JSON.stringify({
      name: "probe-market",
      owner: { name: "probe" },
      plugins: [{ name: PROBE_PLUGIN, source: `./plugins/${PROBE_PLUGIN}`, description: "probe" }],
    }),
  );
  writeFileSync(
    path.join(repository, "plugins", PROBE_PLUGIN, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: PROBE_PLUGIN, description: "probe", version: "1.0.0" }),
  );
  writeFileSync(
    path.join(skill, "SKILL.md"),
    "---\nname: probe-skill\ndescription: PROBE-PLUGIN-SKILL-MARKER the probe plugin's skill\n---\nProbe.\n",
  );
  for (const args of [
    ["init", "-q"],
    ["add", "-A"],
    ["-c", "user.name=probe", "-c", "user.email=probe@example.com", "commit", "-q", "-m", "market"],
  ]) {
    const result = spawnSync("git", args, { cwd: repository, encoding: "utf8" });
    if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  }
  mkdirSync(path.join(dirs.root, ".claude"), { recursive: true });
  writeFileSync(
    path.join(dirs.root, ".claude", "settings.json"),
    JSON.stringify({
      extraKnownMarketplaces: {
        "probe-market": { source: source(repository) },
      },
      enabledPlugins: { [`${PROBE_PLUGIN}@probe-market`]: true },
    }),
  );

  return repository;
}

/** A marketplace the CLI clones from a file address. */
function marketplace(dirs: Readonly<MachineDirs>): void {
  buildMarketplace(dirs, (repository) => ({ source: "git", url: `file://${repository}` }));
}

/** The GitHub repository the marketplace of {@link githubMarketplace} is named after. */
const GITHUB_MARKETPLACE = "probe-owner/probe-market";

/** A marketplace named as a GitHub repository, which the CLI clones over SSH when SSH to GitHub works, unless told to prefer HTTPS. The machine's git rewrites only the HTTPS address to the local repository, and its `ssh` (first on the path) answers GitHub's authentication check as GitHub does but fails any clone, so the clone succeeds only over HTTPS. */
function githubMarketplace(dirs: Readonly<MachineDirs>): void {
  const repository = buildMarketplace(dirs, () => ({
    source: "github",
    repo: GITHUB_MARKETPLACE,
  }));
  script(
    path.join(dirs.bin, "ssh"),
    `#!/bin/sh\necho "$*" >> ${JSON.stringify(path.join(dirs.root, "ssh.log"))}\ncase " $* " in *" -T "*) echo "Hi probe! You've successfully authenticated, but GitHub does not provide shell access." >&2; exit 1 ;; esac\necho "ssh: clone refused" >&2\nexit 128\n`,
  );
  writeFileSync(
    path.join(dirs.root, ".gitconfig"),
    `[url "file://${repository}"]\n\tinsteadOf = https://github.com/${GITHUB_MARKETPLACE}.git\n`,
  );
}

/** The names of the plugins the run's init message lists: the plugins loaded for the first query. */
function initPluginNames(view: Readonly<MachineView>): readonly string[] {
  const init = view.raw.split("\n").find((line) => line.includes('"subtype":"init"'));
  if (init === undefined) return [];
  const parsed: unknown = JSON.parse(init);
  if (typeof parsed !== "object" || parsed === null || !("plugins" in parsed)) return [];
  const plugins = parsed.plugins;
  if (!Array.isArray(plugins)) return [];

  return plugins.flatMap((plugin: unknown) =>
    typeof plugin === "object" &&
    plugin !== null &&
    "name" in plugin &&
    typeof plugin.name === "string"
      ? [plugin.name]
      : [],
  );
}

/** A first run that installs the marketplace's plugin and then commits a new version of it to the repository the marketplace came from. */
const NEW_PLUGIN_VERSION: NonNullable<MachineConditions["setup"]> = {
  env: "CLAUDE_CODE_SYNC_PLUGIN_INSTALL=1",
  plan: steps(
    bash(
      `cd ../market && printf '{"name":"${PROBE_PLUGIN}","description":"probe","version":"2.0.0"}' > plugins/${PROBE_PLUGIN}/.claude-plugin/plugin.json && git -c user.name=probe -c user.email=probe@example.com commit -qam v2`,
    ),
  ),
};

/** The version of the probe plugin the CLI has recorded as installed, or a note that none is. */
function installedVersion(view: Readonly<MachineView>): string {
  const recorded = machineText(
    path.join(view.dirs.root, ".claude", "plugins", "installed_plugins.json"),
  );
  const version = /"version":\s*"([^"]+)"/.exec(recorded)?.[1];

  return version === undefined ? "no plugin recorded as installed" : `version ${version} installed`;
}

export const PLUGIN_CASES: readonly MachineCase[] = [
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_PLUGIN_PREFER_HTTPS"],
    given: {
      exact: true,
      flags: PRINT_RUN,
      prepare: githubMarketplace,
      env: "CLAUDE_CODE_SYNC_PLUGIN_INSTALL=1",
    },
    setting: { env: "CLAUDE_CODE_PLUGIN_PREFER_HTTPS=1" },
    shows: (view: Readonly<MachineView>): string | undefined =>
      initPluginNames(view).includes(PROBE_PLUGIN) &&
      machineText(path.join(view.dirs.root, "ssh.log")) === ""
        ? "the GitHub marketplace was cloned over HTTPS without SSH being tried, which the run without it tried first"
        : undefined,
  },
  {
    kind: "limit",
    names: ["CLAUDE_CODE_PLUGIN_KEEP_MARKETPLACE_ON_FAILURE"],
    // A first run clones the marketplace and then removes the repository it came from. A print run does not refresh a clone it already holds, so it neither fails to refresh nor discards the clone, with the variable or without it.
    given: {
      exact: true,
      flags: PRINT_RUN,
      prepare: marketplace,
      env: "CLAUDE_CODE_SYNC_PLUGIN_INSTALL=1",
      setup: {
        env: "CLAUDE_CODE_SYNC_PLUGIN_INSTALL=1",
        plan: steps(bash("rm -rf ../market")),
      },
    },
    setting: { env: "CLAUDE_CODE_PLUGIN_KEEP_MARKETPLACE_ON_FAILURE=1" },
    observe: ({ dirs }: Readonly<MachineView>): string =>
      existsSync(
        path.join(
          dirs.root,
          ".claude",
          "plugins",
          "marketplaces",
          "probe-market",
          ".claude-plugin",
          "marketplace.json",
        ),
      )
        ? "the marketplace clone was kept although its source was gone"
        : "the marketplace clone was discarded",
  },
  {
    kind: "limit",
    names: ["FORCE_AUTOUPDATE_PLUGINS"],
    // A print run does not update an installed plugin from its marketplace at start, so a version committed after the install is not taken, with the variable or without it.
    given: {
      exact: true,
      flags: PRINT_RUN,
      prepare: marketplace,
      env: "CLAUDE_CODE_SYNC_PLUGIN_INSTALL=1",
      setup: NEW_PLUGIN_VERSION,
    },
    setting: { env: "FORCE_AUTOUPDATE_PLUGINS=1" },
    observe: installedVersion,
  },
  {
    kind: "limit",
    names: ["CLAUDE_CODE_ENABLE_BACKGROUND_PLUGIN_REFRESH"],
    // The same holds when the update is forced, and with the background refresh on as well.
    given: {
      exact: true,
      flags: PRINT_RUN,
      prepare: marketplace,
      env: "CLAUDE_CODE_SYNC_PLUGIN_INSTALL=1\nFORCE_AUTOUPDATE_PLUGINS=1",
      setup: NEW_PLUGIN_VERSION,
    },
    setting: { env: "CLAUDE_CODE_ENABLE_BACKGROUND_PLUGIN_REFRESH=1" },
    observe: installedVersion,
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_SYNC_PLUGIN_INSTALL_TIMEOUT_MS"],
    // A run that waits for its plugins gives up waiting after the time the variable names, and starts its first query without them.
    given: {
      exact: true,
      flags: PRINT_RUN,
      prepare: marketplace,
      env: "CLAUDE_CODE_SYNC_PLUGIN_INSTALL=1",
    },
    setting: { env: "CLAUDE_CODE_SYNC_PLUGIN_INSTALL_TIMEOUT_MS=1" },
    shows: (view: Readonly<MachineView>): string | undefined =>
      initPluginNames(view).length > 0 && !initPluginNames(view).includes(PROBE_PLUGIN)
        ? "the first query started without the plugin, which the wait was cut short before"
        : undefined,
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_PLUGIN_GIT_TIMEOUT_MS"],
    // The clone of a marketplace is stopped after the time the variable names, so the plugin it offers is not installed.
    given: {
      exact: true,
      flags: PRINT_RUN,
      prepare: marketplace,
      env: "CLAUDE_CODE_SYNC_PLUGIN_INSTALL=1",
    },
    setting: { env: "CLAUDE_CODE_PLUGIN_GIT_TIMEOUT_MS=1" },
    shows: (view: Readonly<MachineView>): string | undefined =>
      initPluginNames(view).length > 0 && !initPluginNames(view).includes(PROBE_PLUGIN)
        ? "the marketplace clone was stopped by the time limit, so the plugin was not installed"
        : undefined,
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_SYNC_PLUGIN_INSTALL"],
    // The marketplace is cloned and the plugin installed in the background of a print run, after the first query has started, unless the run waits for them.
    given: { exact: true, flags: PRINT_RUN, prepare: marketplace },
    setting: { env: "CLAUDE_CODE_SYNC_PLUGIN_INSTALL=1" },
    shows: (view: Readonly<MachineView>): string | undefined =>
      initPluginNames(view).includes(PROBE_PLUGIN)
        ? "the plugin from a marketplace cloned on the machine was installed before the first query"
        : undefined,
  },
];
