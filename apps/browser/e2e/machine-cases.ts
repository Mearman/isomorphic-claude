/**
 * The settings the machine script shows taking effect, or checks as limits, on a sandbox agent chosen on the page: each acts only where the CLI has a real shell, git, ripgrep and programs, which the machine in memory does not have. A case runs on a fresh machine without its setting and on another with it.
 */
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import process from "node:process";
import { otlpRecordsOf } from "./effect-cases/otlp.ts";
import { KEY_PASSPHRASE, makePki, startRefusingProxy, startTlsFront } from "./machine-net.ts";
import type {
  RequestSummary,
  Step,
  StepContext,
  ToolResult,
} from "claude-runtime/testing/mock-server.ts";

/** The directories of one machine: the agent's root (also the CLI's home), the working directory (a git repository holding `a.txt`) and a directory first on the agent's `PATH`. */
export interface MachineDirs {
  readonly root: string;
  readonly work: string;
  readonly bin: string;
}

/** What a case sees of one run: what the mock model and the page recorded, and the machine's files afterwards. */
export interface MachineView {
  readonly status: string;
  /** The stream-json output the page shows. */
  readonly raw: string;
  /** Every request the mock received during the run. */
  readonly requests: readonly Readonly<RequestSummary>[];
  readonly toolResults: readonly ToolResult[];
  readonly dirs: MachineDirs;
  /** What the case's own servers recorded, in order (see `MachineConditions.servers`); empty for a case with none. */
  readonly serverLog: readonly string[];
}

/** The servers a case runs beside the mock for one run: the placeholders they add for the flags and variables (`{name}` for each key), what they have recorded, and how to stop them. */
export interface MachineServers {
  readonly values: Readonly<Record<string, string>>;
  readonly log: () => readonly string[];
  close: () => Promise<void>;
}

/** What a case gives the page and the mock, in both runs or in the run with the setting. */
export interface MachineSettings {
  /** The extra flags, as typed. `{root}` stands for the agent's root, `{work}` for the working directory and `{mock}` for the origin of the run's mock model. */
  readonly flags?: string;
  /** The extra variables, one `NAME=value` per line, with the same placeholders. */
  readonly env?: string;
}

/** What both runs of a case share. */
export interface MachineConditions extends MachineSettings {
  /** Writes what the run needs onto the machine before it starts. */
  readonly prepare?: (dirs: Readonly<MachineDirs>) => void;
  /** The scripted tool calls, one per model turn; without it the mock answers with text at once. */
  readonly plan?: (context: Readonly<StepContext>) => Step | undefined;
  /** Runs in the page's exact mode: the flags and variables are the whole argument list and environment besides the credential, with none of the page's own options or switches. */
  readonly exact?: true;
  /** Runs under Claude Code's own sign-in, which sets no credential, so the run may name the variables the credential control otherwise owns, such as the address its requests go to. */
  readonly signIn?: true;
  /** Starts the agent with `--allow-net`, so the CLI's requests leave from the machine. */
  readonly network?: true;
  /** Variables of the agent's own environment, beside its path and locale: what the machine itself is set up with, such as the trust store its TLS reads. */
  readonly agentEnv?: (dirs: Readonly<MachineDirs>) => Readonly<Record<string, string>>;
  /** Starts servers for the run beside the mock model, which listens at `mockPort`. */
  readonly servers?: (
    context: Readonly<{ dirs: MachineDirs; mockPort: number }>,
  ) => Promise<MachineServers>;
  /** A run made first on the same machine, in the same conversation, which the run under test then resumes. */
  readonly setup?: MachineSettings & {
    readonly plan?: (context: Readonly<StepContext>) => Step | undefined;
  };
}

/** A setting shown taking effect on the machine. */
export interface MachineEffect {
  readonly kind: "effect";
  /** The manifest names it shows. */
  readonly covers: readonly string[];
  readonly given?: MachineConditions;
  /** The setting under test, given only to the second run. */
  readonly setting: MachineSettings;
  /** What the run showed of the effect, or undefined when it showed nothing: it must be undefined for the run without the setting. */
  readonly shows: (view: Readonly<MachineView>) => string | undefined;
}

/** A recorded limit checked on the machine: the run with the setting must observe what the run without it does, which is what the recorded reason says. */
export interface MachineLimit {
  readonly kind: "limit";
  /** The manifest names whose reason it checks. */
  readonly names: readonly string[];
  readonly given?: MachineConditions;
  readonly setting: MachineSettings;
  /** What the run observed that the reason is about; the case fails when it is empty in either run or differs between them. */
  readonly observe: (view: Readonly<MachineView>) => string;
}

/** One case of the machine script. */
export type MachineCase = MachineEffect | MachineLimit;

/** A scripted Bash call. */
function bash(command: string): Step {
  return { tool: "Bash", input: { command, description: "probe" } };
}

/** A plan that makes each of `calls` in turn, one per model turn, then finishes. */
function steps(...calls: readonly Step[]): (context: Readonly<StepContext>) => Step | undefined {
  return (context) => calls[context.results.length];
}

/** The text of a file on the machine, or an empty string when there is none. */
export function machineText(file: string): string {
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}

/** Writes the project settings of the working directory. */
function projectSettings(
  dirs: Readonly<MachineDirs>,
  settings: Readonly<Record<string, unknown>>,
): void {
  mkdirSync(path.join(dirs.work, ".claude"), { recursive: true });
  writeFileSync(path.join(dirs.work, ".claude", "settings.json"), JSON.stringify(settings));
}

/** The hooks of an event as settings write them: one command, run through a shell in the working directory. */
function hook(command: string): readonly Readonly<Record<string, unknown>>[] {
  return [{ hooks: [{ type: "command", command }] }];
}

/** The model requests of the CLI's own turns: the ones that carry tools. */
function turns(view: Readonly<MachineView>): readonly Readonly<RequestSummary>[] {
  return view.requests.filter(
    (request) => request.toolCount > 0 && request.url.startsWith("/v1/messages"),
  );
}

/** The first `name` on this process's path outside a version manager's shims, or undefined when there is none. */
function programOnPath(name: string): string | undefined {
  return (process.env["PATH"] ?? "")
    .split(path.delimiter)
    .map((directory) => path.join(directory, name))
    .find(
      (candidate) => existsSync(candidate) && !candidate.includes(`${path.sep}shims${path.sep}`),
    );
}

/** The real ripgrep binary: the one on the path, or the one a version manager's shim stands for. */
export function ripgrepBinary(): string {
  const found = programOnPath("rg");
  if (found === undefined)
    throw new Error("ripgrep is not on PATH outside a version manager's shims");

  return found;
}

/**
 * The machine's bubblewrap where Claude Code needs one, or undefined where it does not: Claude Code built for Linux refuses to start with the subprocess environment scrub on unless it finds bubblewrap, which the script caps case turns on, and the macOS build has no such check.
 * @throws Error - On Linux, when bubblewrap is not on the path.
 */
export function bubblewrapBinary(): string | undefined {
  if (process.platform !== "linux") return undefined;
  const found = programOnPath("bwrap");
  if (found === undefined)
    throw new Error(
      "bubblewrap is not on PATH: on Linux the script caps case needs it (apt install bubblewrap)",
    );

  return found;
}

/** Writes an executable script. */
function script(file: string, text: string): void {
  writeFileSync(file, text);
  chmodSync(file, 0o755);
}

/** A stdio MCP server the CLI starts on the machine: the end-to-end echo server, run by this Node. */
const MCP_SERVER = {
  command: process.execPath,
  args: [path.join(import.meta.dirname, "mcp-echo-server.ts")],
};

/** What the memory file of the automount case says, by which a request that holds it is known. */
const PARENT_MEMORY = "PROBE-PARENT-MEMORY";

/** How long a SessionEnd hook of the timeout case sleeps: longer than the CLI's default budget of 1.5 s, shorter than the budget the case sets. */
const SESSION_END_SLEEP_SECONDS = 4;

/** How long the slow ripgrep of the Glob timeout case takes before it searches: longer than the 1 s the case sets, shorter than the CLI's default of 20 s. */
const SLOW_RIPGREP_SECONDS = 4;

/** How many times the Stop hook of the block cap case blocked the turn from ending, from its log. */
function blocks(view: Readonly<MachineView>): number {
  return machineText(path.join(view.dirs.work, "stop.log"))
    .split("\n")
    .filter((line) => line === "block").length;
}

/** The words of a print run in exact mode, where the page adds none of its own: a run given no `-p` would start interactive and end on the agent without a terminal. */
const PRINT_RUN = "-p --output-format stream-json --verbose";

/** A print run in exact mode on the machine with telemetry on and every OTLP exporter pointed at the mock: the page then passes only its credential (the gateway's base URL) besides these, none of its switches of telemetry or nonessential traffic. */
const TELEMETRY_RUN: MachineConditions = {
  exact: true,
  flags: PRINT_RUN,
  env: [
    "CLAUDE_CODE_ENABLE_TELEMETRY=1",
    "OTEL_EXPORTER_OTLP_PROTOCOL=http/json",
    "OTEL_EXPORTER_OTLP_ENDPOINT={mock}",
    "OTEL_METRICS_EXPORTER=otlp",
    "OTEL_LOGS_EXPORTER=otlp",
    "OTEL_METRIC_EXPORT_INTERVAL=500",
    "OTEL_LOGS_EXPORT_INTERVAL=500",
  ].join("\n"),
};

/** The address of the remote the repository attributes name. */
const REMOTE = "https://github.com/probe-owner/probe-repository.git";

/** Gives the machine's repository a remote named origin. */
function addRemote(dirs: Readonly<MachineDirs>): void {
  const result = spawnSync("git", ["remote", "add", "origin", REMOTE], {
    cwd: dirs.work,
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error(`git remote add: ${result.stderr}`);
}

/** The headers helper script, which records each time it runs and prints one header. */
function headersHelper(dirs: Readonly<MachineDirs>): void {
  script(
    path.join(dirs.bin, "otel-headers"),
    `#!/bin/sh\necho ran >> ${JSON.stringify(path.join(dirs.root, "helper.log"))}\necho '{"x-probe-helper":"on"}'\n`,
  );
  projectSettings(dirs, { otelHeadersHelper: path.join(dirs.bin, "otel-headers") });
}

/** How many times the headers helper ran. */
function helperRuns(dirs: Readonly<MachineDirs>): number {
  return machineText(path.join(dirs.root, "helper.log"))
    .split("\n")
    .filter((line) => line !== "").length;
}

/** The servers of a case whose model requests go to an https front to the mock, made with the run's certificates: `{front}` is the front's origin and `{pki}` the directory of the certificates on the machine. With `requireClientCert` the front refuses a client that shows no certificate of the run's CA. */
function tlsFront(requireClientCert: boolean): NonNullable<MachineConditions["servers"]> {
  return async ({ dirs, mockPort }) => {
    const pki = makePki(dirs.root);
    const front = await startTlsFront(pki, mockPort, { requireClientCert });

    return {
      values: { front: `https://127.0.0.1:${String(front.port)}`, pki: pki.directory },
      log: () => front.log,
      close: front.close,
    };
  };
}

/** The servers of a case whose requests may go through a proxy that refuses them: `{proxy}` is its origin. */
const refusingProxy: NonNullable<MachineConditions["servers"]> = async () => {
  const proxy = await startRefusingProxy();

  return {
    values: { proxy: `http://127.0.0.1:${String(proxy.port)}` },
    log: () => proxy.log,
    close: proxy.close,
  };
};

/** The variables of a run whose model requests go to the https front, trusting the run's CA, with no retry of a request that fails, so a refused handshake ends the run at once. */
/** A key of an Anthropic API key's shape, which a run under Claude Code's own sign-in needs to make a request at all; the mock takes any. */
const PROBE_KEY = "ANTHROPIC_API_KEY=sk-ant-api03-machine-probe-key";

const THROUGH_FRONT = [
  PROBE_KEY,
  "ANTHROPIC_BASE_URL={front}",
  "NODE_EXTRA_CA_CERTS={pki}/ca.pem",
  "CLAUDE_CODE_MAX_RETRIES=0",
].join("\n");

/** What a network case shows when the model was reached: the count of the CLI's turns, and what the case's servers recorded. */
function reached(view: Readonly<MachineView>): string {
  return `${String(turns(view).length)} model turns; servers saw ${JSON.stringify(view.serverLog.slice(0, 6))}`;
}

/** The CLI's default cap on consecutive Stop hook blocks, past which it ends the turn anyway. */
const DEFAULT_STOP_BLOCK_CAP = 8;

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
    typeof plugin === "object" && plugin !== null && "name" in plugin && typeof plugin.name === "string"
      ? [plugin.name]
      : [],
  );
}

export const MACHINE_CASES: readonly MachineCase[] = [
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
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_CLIENT_CERT", "CLAUDE_CODE_CLIENT_KEY"],
    // The front requires a client certificate in the handshake: the machine's TLS shows the one the CLI names, which a browser's fetch cannot.
    given: {
      exact: true,
      signIn: true,
      flags: PRINT_RUN,
      network: true,
      servers: tlsFront(true),
      env: THROUGH_FRONT,
    },
    setting: {
      env: "CLAUDE_CODE_CLIENT_CERT={pki}/client.pem\nCLAUDE_CODE_CLIENT_KEY={pki}/client.key",
    },
    shows: (view: Readonly<MachineView>): string | undefined =>
      turns(view).length > 0 && view.serverLog.includes("client machine-e2e-client")
        ? `the front saw the client certificate: ${reached(view)}`
        : undefined,
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_CLIENT_KEY_PASSPHRASE"],
    // Both runs name the certificate and the encrypted key; only the passphrase opens the key.
    given: {
      exact: true,
      signIn: true,
      flags: PRINT_RUN,
      network: true,
      servers: tlsFront(true),
      env: `${THROUGH_FRONT}\nCLAUDE_CODE_CLIENT_CERT={pki}/client.pem\nCLAUDE_CODE_CLIENT_KEY={pki}/client-encrypted.key`,
    },
    setting: { env: `CLAUDE_CODE_CLIENT_KEY_PASSPHRASE=${KEY_PASSPHRASE}` },
    shows: (view: Readonly<MachineView>): string | undefined =>
      turns(view).length > 0 && view.serverLog.includes("client machine-e2e-client")
        ? `the encrypted key was opened and shown: ${reached(view)}`
        : undefined,
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_DISABLE_MTLS_RELOAD_ON_STALE_CONNECTION"],
    // The front resets the first model request's connection after the client certificate files have been replaced with a second certificate; the CLI reads them again for its retry unless the setting stops it.
    given: {
      exact: true,
      signIn: true,
      flags: PRINT_RUN,
      network: true,
      servers: async ({
        dirs,
        mockPort,
      }: Readonly<{ dirs: MachineDirs; mockPort: number }>): Promise<MachineServers> => {
        const pki = makePki(dirs.root);
        const live = {
          cert: path.join(pki.directory, "live.pem"),
          key: path.join(pki.directory, "live.key"),
        };
        copyFileSync(pki.clientCert, live.cert);
        copyFileSync(pki.clientKey, live.key);
        const front = await startTlsFront(pki, mockPort, {
          requireClientCert: true,
          resetFirst: () => {
            copyFileSync(pki.secondCert, live.cert);
            copyFileSync(pki.secondKey, live.key);
          },
        });

        return {
          values: { front: `https://127.0.0.1:${String(front.port)}`, pki: pki.directory },
          log: () => front.log,
          close: front.close,
        };
      },
      env: `${PROBE_KEY}\nANTHROPIC_BASE_URL={front}\nNODE_EXTRA_CA_CERTS={pki}/ca.pem\nCLAUDE_CODE_CLIENT_CERT={pki}/live.pem\nCLAUDE_CODE_CLIENT_KEY={pki}/live.key`,
    },
    setting: { env: "CLAUDE_CODE_DISABLE_MTLS_RELOAD_ON_STALE_CONNECTION=1" },
    shows: (view: Readonly<MachineView>): string | undefined =>
      turns(view).length > 0 &&
      view.serverLog.length >= 2 &&
      view.serverLog.every((line) => line === "client machine-e2e-client")
        ? `the retry after the reset showed the certificate first read: ${reached(view)}`
        : undefined,
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_CERT_STORE"],
    // The machine's system store holds the run's CA (its OpenSSL reads SSL_CERT_FILE) and the runtime's bundled set does not; the CLI trusts both by default, and only the bundled set with the setting.
    given: {
      exact: true,
      signIn: true,
      flags: PRINT_RUN,
      network: true,
      servers: tlsFront(false),
      agentEnv: (dirs: Readonly<MachineDirs>) => ({
        SSL_CERT_FILE: path.join(dirs.root, "pki", "ca.pem"),
      }),
      env: `${PROBE_KEY}\nANTHROPIC_BASE_URL={front}\nCLAUDE_CODE_MAX_RETRIES=0`,
    },
    setting: { env: "CLAUDE_CODE_CERT_STORE=bundled" },
    shows: (view: Readonly<MachineView>): string | undefined =>
      turns(view).length === 0 && view.raw.includes("NODE_EXTRA_CA_CERTS")
        ? "with only the bundled store the CLI refused the front's certificate, which the machine's system store vouches for"
        : undefined,
  },
  {
    kind: "effect",
    covers: ["NO_PROXY"],
    // Every request goes to a proxy that refuses it, unless NO_PROXY names the mock's host; the machine's fetch honours the proxy the CLI names, which a browser's fetch ignores.
    given: {
      exact: true,
      signIn: true,
      flags: PRINT_RUN,
      network: true,
      servers: refusingProxy,
      env: `${PROBE_KEY}\nHTTPS_PROXY={proxy}\nHTTP_PROXY={proxy}\nANTHROPIC_BASE_URL={mock}\nCLAUDE_CODE_MAX_RETRIES=0`,
    },
    setting: { env: "NO_PROXY=127.0.0.1" },
    shows: (view: Readonly<MachineView>): string | undefined =>
      turns(view).length > 0 && !view.serverLog.some((line) => line.includes("/v1/messages"))
        ? `the model request went around the proxy: ${reached(view)}`
        : undefined,
  },
  {
    kind: "effect",
    covers: ["--maintenance"],
    given: {
      prepare: (dirs: Readonly<MachineDirs>): void => {
        projectSettings(dirs, { hooks: { Setup: hook("echo SETUP-HOOK-RAN >> hooks.log") } });
      },
    },
    setting: { flags: "--maintenance" },
    shows: ({ dirs }: Readonly<MachineView>): string | undefined =>
      machineText(path.join(dirs.work, "hooks.log")).includes("SETUP-HOOK-RAN")
        ? "the Setup hook ran"
        : undefined,
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS"],
    given: {
      prepare: (dirs: Readonly<MachineDirs>): void => {
        projectSettings(dirs, {
          hooks: {
            SessionEnd: hook(
              `sleep ${String(SESSION_END_SLEEP_SECONDS)}; echo END-HOOK-RAN >> hooks.log`,
            ),
          },
        });
      },
    },
    setting: { env: "CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS=20000" },
    shows: ({ dirs }: Readonly<MachineView>): string | undefined =>
      machineText(path.join(dirs.work, "hooks.log")).includes("END-HOOK-RAN")
        ? `a SessionEnd hook that sleeps ${String(SESSION_END_SLEEP_SECONDS)} s finished`
        : undefined,
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_STOP_HOOK_BLOCK_CAP"],
    given: {
      prepare: (dirs: Readonly<MachineDirs>): void => {
        projectSettings(dirs, {
          hooks: {
            Stop: hook(`echo block >> stop.log; echo '{"decision":"block","reason":"keep going"}'`),
          },
        });
      },
    },
    setting: { env: "CLAUDE_CODE_STOP_HOOK_BLOCK_CAP=1" },
    shows: (view: Readonly<MachineView>): string | undefined => {
      const blocked = blocks(view);

      return blocked > 0 && blocked < DEFAULT_STOP_BLOCK_CAP && turns(view).length === blocked
        ? `the turn ended after ${String(blocked)} blocks and ${String(turns(view).length)} model turns`
        : undefined;
    },
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_SHELL"],
    given: {
      prepare: (dirs: Readonly<MachineDirs>): void => {
        const shells = path.join(dirs.root, ".tmp", "shell");
        mkdirSync(shells, { recursive: true });
        script(
          path.join(shells, "bash"),
          '#!/bin/bash\nexport PROBE_SHELL=wrapped\nexec /bin/bash "$@"\n',
        );
      },
      plan: steps(bash("echo shell=$PROBE_SHELL")),
    },
    setting: { env: "CLAUDE_CODE_SHELL={root}/.tmp/shell/bash" },
    shows: ({ toolResults }: Readonly<MachineView>): string | undefined =>
      toolResults[0]?.text.includes("shell=wrapped") === true
        ? "the Bash step ran the named shell"
        : undefined,
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_GLOB_HIDDEN", "CLAUDE_CODE_GLOB_NO_IGNORE"],
    given: {
      // Ripgrep lets a file the pattern names past its hidden and ignore rules, so the files that show the rules sit in a hidden and an ignored directory, which it then does not enter.
      prepare: (dirs: Readonly<MachineDirs>): void => {
        mkdirSync(path.join(dirs.work, ".hidden"));
        mkdirSync(path.join(dirs.work, "ignored"));
        writeFileSync(path.join(dirs.work, ".hidden", "in-hidden.txt"), "x\n");
        writeFileSync(path.join(dirs.work, "ignored", "in-ignored.txt"), "x\n");
        writeFileSync(path.join(dirs.work, ".gitignore"), ".claude/\nignored/\n");
      },
      plan: steps({ tool: "Glob", input: { pattern: "**/*.txt" } }),
    },
    setting: { env: "CLAUDE_CODE_GLOB_HIDDEN=0\nCLAUDE_CODE_GLOB_NO_IGNORE=0" },
    shows: ({ toolResults }: Readonly<MachineView>): string | undefined => {
      const listed = toolResults[0]?.text ?? "";

      return listed.includes("a.txt") &&
        !listed.includes("in-hidden.txt") &&
        !listed.includes("in-ignored.txt")
        ? "Glob left out the hidden and the ignored directory"
        : undefined;
    },
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_GLOB_TIMEOUT_SECONDS"],
    given: {
      prepare: (dirs: Readonly<MachineDirs>): void => {
        script(
          path.join(dirs.bin, "rg"),
          `#!/bin/sh\nsleep ${String(SLOW_RIPGREP_SECONDS)}\nexec ${JSON.stringify(ripgrepBinary())} "$@"\n`,
        );
      },
      plan: steps({ tool: "Glob", input: { pattern: "**/*.txt" } }),
    },
    setting: { env: "CLAUDE_CODE_GLOB_TIMEOUT_SECONDS=1" },
    shows: ({ toolResults }: Readonly<MachineView>): string | undefined =>
      (toolResults[0]?.text ?? "").includes("timed out after 1 second")
        ? "Glob gave up after 1 s"
        : undefined,
  },
  {
    kind: "effect",
    covers: ["--worktree"],
    given: { plan: steps(bash("pwd; git rev-parse --abbrev-ref HEAD")) },
    setting: { flags: "--worktree probe" },
    shows: ({ toolResults, dirs }: Readonly<MachineView>): string | undefined => {
      const text = toolResults[0]?.text ?? "";

      return text.includes(path.join(dirs.work, ".claude", "worktrees", "probe"))
        ? "the session ran in a new git worktree"
        : undefined;
    },
  },
  {
    kind: "effect",
    covers: ["--strict-mcp-config"],
    given: {
      prepare: (dirs: Readonly<MachineDirs>): void => {
        writeFileSync(
          path.join(dirs.root, ".claude.json"),
          JSON.stringify({ mcpServers: { userecho: MCP_SERVER } }),
        );
        writeFileSync(
          path.join(dirs.root, "mcp.json"),
          JSON.stringify({ mcpServers: { flagecho: MCP_SERVER } }),
        );
      },
      flags: "--mcp-config {root}/mcp.json",
    },
    setting: { flags: "--strict-mcp-config" },
    shows: (view: Readonly<MachineView>): string | undefined => {
      const offered = turns(view).flatMap((request) => [
        ...request.toolNames,
        ...request.deferredToolNames,
      ]);

      return offered.includes("mcp__flagecho__echo") && !offered.includes("mcp__userecho__echo")
        ? "only the --mcp-config server was connected"
        : undefined;
    },
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_SCRIPT_CAPS"],
    // The caps apply only where the subprocess environment scrub is on, which both runs have. On a Linux agent Claude Code refuses to start with the scrub on unless bubblewrap is installed; it checks the caps before it starts the command, so the case holds whether or not bubblewrap can make namespaces there.
    given: {
      env: "CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1",
      plan: steps(bash("echo one; echo two; echo three")),
    },
    setting: { env: 'CLAUDE_CODE_SCRIPT_CAPS={"echo":1}' },
    shows: ({ toolResults }: Readonly<MachineView>): string | undefined =>
      (toolResults[0]?.text ?? "").includes("Script call limit exceeded: echo has been called")
        ? "the Bash step was stopped at the cap on echo"
        : undefined,
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_DROP_UNAVAILABLE_DEFERRED_TOOL"],
    given: {
      prepare: (dirs: Readonly<MachineDirs>): void => {
        writeFileSync(
          path.join(dirs.root, "mcp.json"),
          JSON.stringify({ mcpServers: { probe: MCP_SERVER } }),
        );
        writeFileSync(
          path.join(dirs.work, "defer.json"),
          JSON.stringify({
            hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "defer" },
          }),
        );
      },
      // A first run whose PreToolUse hook defers the call to the MCP tool, so the session ends on a call that never ran; the run under test resumes it without the MCP server.
      setup: {
        flags: `--mcp-config {root}/mcp.json --allowedTools mcp__probe__echo --settings '${JSON.stringify(
          {
            hooks: {
              PreToolUse: [
                {
                  matcher: "mcp__probe__echo",
                  hooks: [{ type: "command", command: "cat defer.json" }],
                },
              ],
            },
          },
        )}'`,
        plan: ({ results, deferredToolNames }: Readonly<StepContext>): Step | undefined =>
          [
            {
              tool: "ToolSearch",
              input: { query: `select:${deferredToolNames.join(",")}`, max_results: 20 },
            },
            { tool: "mcp__probe__echo", input: { text: "ping" } },
          ][results.length],
      },
    },
    setting: { env: "CLAUDE_CODE_DROP_UNAVAILABLE_DEFERRED_TOOL=1" },
    shows: (view: Readonly<MachineView>): string | undefined =>
      view.status === "exit 0" &&
      turns(view).length > 0 &&
      !view.raw.includes("its deferred call didn't run")
        ? "the resumed run dropped the deferred call and asked the model"
        : undefined,
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_AUTOMOUNT_ROOTS"],
    // A memory file in the folder above the working directory is read into the conversation unless that folder is named as an automount root, which upward lookups skip.
    given: {
      prepare: (dirs: Readonly<MachineDirs>): void => {
        writeFileSync(path.join(dirs.root, "CLAUDE.md"), `${PARENT_MEMORY}\n`);
      },
    },
    setting: { env: "CLAUDE_CODE_AUTOMOUNT_ROOTS={root}" },
    shows: (view: Readonly<MachineView>): string | undefined => {
      const asked = turns(view);

      return asked.length > 0 &&
        !asked.some((request) => request.messageText.includes(PARENT_MEMORY))
        ? "the memory file above the working directory was not looked for"
        : undefined;
    },
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_DISABLE_DEFERRED_TOOL_RESUME"],
    // A first run whose PreToolUse hook defers a Bash call ends on a call that never ran; resuming it runs the call, which the hook then allows, unless deferred calls are not to be resumed.
    given: {
      prepare: (dirs: Readonly<MachineDirs>): void => {
        script(
          path.join(dirs.bin, "defer-once"),
          `#!/bin/sh\nif [ -f asked ]; then decision=allow; else : > asked; decision=defer; fi\nprintf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"%s"}}' "$decision"\n`,
        );
        projectSettings(dirs, {
          hooks: {
            PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "defer-once" }] }],
          },
        });
      },
      setup: { plan: steps(bash("echo ran >> resumed.log")) },
    },
    setting: { env: "CLAUDE_CODE_DISABLE_DEFERRED_TOOL_RESUME=1" },
    shows: (view: Readonly<MachineView>): string | undefined =>
      view.status === "exit 0" &&
      turns(view).length > 0 &&
      machineText(path.join(view.dirs.work, "resumed.log")) === ""
        ? "the resumed run left the deferred call unrun and asked the model"
        : undefined,
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_BASH_EDIT_DIFF"],
    // Off by default under the page's permission mode; on, the CLI looks for what a Bash step changed in the repository and reports it with the step's result, which the stream carries.
    given: { plan: steps(bash("echo more >> a.txt")) },
    setting: { env: "CLAUDE_CODE_BASH_EDIT_DIFF=1" },
    shows: ({ raw }: Readonly<MachineView>): string | undefined =>
      raw.includes('"bashEditDiff":') ? "the Bash result carries the edit diff report" : undefined,
  },
  {
    kind: "effect",
    covers: ["OTEL_METRICS_INCLUDE_REPOSITORY"],
    // The repository attributes come from the working directory's git remote, which the machine's real git reads.
    given: { ...TELEMETRY_RUN, prepare: addRemote },
    setting: { env: "OTEL_METRICS_INCLUDE_REPOSITORY=1" },
    shows: ({ requests }: Readonly<MachineView>): string | undefined =>
      otlpRecordsOf(requests).some(
        (record) => record.attributes["vcs.repository.name"] !== undefined,
      )
        ? "exported records name the repository"
        : undefined,
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_OTEL_HEADERS_HELPER_DEBOUNCE_MS"],
    // The exporters ask the helper for their headers again only once the debounce has passed since it last ran.
    given: { ...TELEMETRY_RUN, prepare: headersHelper },
    setting: { env: "CLAUDE_CODE_OTEL_HEADERS_HELPER_DEBOUNCE_MS=0" },
    shows: ({ dirs }: Readonly<MachineView>): string | undefined =>
      helperRuns(dirs) > 1 ? `the headers helper ran ${String(helperRuns(dirs))} times` : undefined,
  },
];

/** The names a machine effect case shows. */
export const MACHINE_COVERS: readonly string[] = MACHINE_CASES.flatMap((machineCase) =>
  machineCase.kind === "effect" ? machineCase.covers : [],
);

/** The names a machine limit case checks. */
export const MACHINE_LIMIT_NAMES: readonly string[] = MACHINE_CASES.flatMap((machineCase) =>
  machineCase.kind === "limit" ? machineCase.names : [],
);
