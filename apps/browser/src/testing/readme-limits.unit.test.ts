import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { build } from "esbuild";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { bundleBrowser, rewriteBunSource } from "claude-runtime/build/bundle.ts";
import { NODE_SHIMS_ROOT } from "claude-runtime/build/shims-root.ts";
import { heldLocations } from "claude-runtime/host/held.ts";
import {
  buildScenario,
  defaultOptions,
  validateOptions,
  type Credential,
} from "claude-runtime/host/scenario.ts";
import { StageError } from "claude-runtime/latest/errors.ts";
import { loadClaudeCode, type LoadSteps } from "claude-runtime/latest/orchestrator.ts";
import { withHeldFiles } from "claude-runtime/runner/held-files.ts";
import { closeServer, listenOnFreePort } from "claude-runtime/testing/http-client.ts";
import { run, shell, vfsDirectory } from "node-shims/shims/child_process/test-support.ts";
import { net } from "node-shims/shims/netstubs.ts";
import { openSession } from "provider-idb/session.ts";
import { createRemoteProvider } from "provider-remote/client.ts";
import { connect } from "provider-remote/websocket-transport.ts";
import { isProviderError } from "providers-contract/errors.ts";
import { resolveFrom } from "providers-contract/paths.ts";
import { startSandboxAgent } from "sandbox-agent/src/agent.ts";
import { BUNDLE_FACTS } from "../../e2e/bundle-facts/facts.ts";
import { createPageSession } from "../page/persistence.ts";
import { initialState } from "../page/state.ts";
import { relayTarget } from "claude-runtime/host/relay.ts";
import {
  DEFAULT_RELAY_POLICY,
  handleRelay,
  isPageRequest,
  isRelayed,
  isServerItself,
} from "../server/proxy.ts";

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

/** The existing source directory of each workspace member; ignores untracked empty folders or stray files. */
function sourceRoots(): readonly string[] {
  return ["apps", "packages"].flatMap((group) =>
    readdirSync(path.join(REPO_ROOT, group), { withFileTypes: true }).flatMap((entry) => {
      if (!entry.isDirectory()) return [];
      const root = path.join(REPO_ROOT, group, entry.name, "src");

      return existsSync(root) ? [root] : [];
    }),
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
      "Claude Code itself is downloaded by the page at run time, so it does not need to be installed locally.",
    because: "the workspace declares no dependency on Claude Code",
    check: () => {
      const manifests = trackedFiles().filter((file) => path.basename(file) === "package.json");
      const depending = manifests.filter((file) =>
        readFileSync(path.join(REPO_ROOT, file), "utf8").includes("@anthropic-ai/claude-code"),
      );

      expect(depending).toEqual([]);
    },
  },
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
    statement: "Nothing else in the CLI's code is changed.",
    because: "the bundler applies only the three mechanical import.meta rewrites",
    check: () => {
      const plain = "export const value = import.meta.url + import.meta.main;\n";
      const withBunMeta =
        "const r = import.meta.require; const a = import.meta.dir; const b = import.meta.dirname;\n";

      expect(rewriteBunSource(plain, "/$bunfs/root")).toBe(plain);
      expect(rewriteBunSource(withBunMeta, "/$bunfs/root")).toBe(
        'const r = require; const a = "/$bunfs/root"; const b = "/$bunfs/root";\n',
      );
    },
  },
  {
    statement: "Same origin only, never reaches its own port, refuses disallowed hosts with `403`",
    because: "the host relay enforces origin, self-port, and allow-list guards on the server",
    check: () => {
      expect(
        isPageRequest({
          headers: { origin: "https://evil.example", host: "127.0.0.1:5173" },
        }),
      ).toBe(false);
      expect(
        isPageRequest({
          headers: { host: "127.0.0.1:5173", "sec-fetch-site": "cross-site" },
        }),
      ).toBe(false);
      const selfTarget = relayTarget("/relay/http/127.0.0.1:5173/index.html");
      expect(selfTarget).toBeDefined();
      expect(selfTarget !== undefined && isServerItself(selfTarget, 5173)).toBe(true);
      const disallowed = relayTarget("/relay/https/example.com/secret");
      expect(disallowed).toBeDefined();
      expect(disallowed !== undefined && isRelayed(DEFAULT_RELAY_POLICY, disallowed)).toBe(false);
    },
  },
  {
    statement:
      "The relay strips the browser's `origin`, `referer`, `cookie`, and `sec-` headers, sets no cookie on the page's origin, and keeps redirects on the relay",
    because:
      "proxyToUpstream drops browser-origin and cookie headers on both sides and rewrites Location to /relay",
    check: async () => {
      let seenHeaders: http.IncomingHttpHeaders = {};
      const upstream = http.createServer((_request, response) => {
        seenHeaders = _request.headers;
        response.writeHead(302, {
          location: "https://claude.ai/next",
          "set-cookie": "session=secret",
        });
        response.end();
      });
      const upstreamPort = await listenOnFreePort(upstream);
      const relay = http.createServer((request, response) => {
        handleRelay(
          request,
          response,
          DEFAULT_RELAY_POLICY,
          () => `http://127.0.0.1:${String(upstreamPort)}`,
        );
      });
      const relayPort = await listenOnFreePort(relay);
      try {
        const reply = await new Promise<{
          status: number | undefined;
          headers: http.IncomingHttpHeaders;
        }>((resolve, reject) => {
          const outgoing = http.request(
            {
              host: "127.0.0.1",
              port: relayPort,
              path: "/relay/https/api.anthropic.com/v1/messages",
              headers: {
                origin: `http://127.0.0.1:${String(relayPort)}`,
                referer: `http://127.0.0.1:${String(relayPort)}/`,
                cookie: "browser=1",
                "sec-fetch-site": "same-origin",
              },
            },
            (incoming) => {
              incoming.resume();
              incoming.on("end", () => {
                resolve({ status: incoming.statusCode, headers: incoming.headers });
              });
            },
          );
          outgoing.on("error", reject);
          outgoing.end();
        });

        expect(reply.status).toBe(302);
        expect(reply.headers["set-cookie"]).toBeUndefined();
        expect(reply.headers.location).toBe("/relay/https/claude.ai/next");
        expect(seenHeaders.origin).toBeUndefined();
        expect(seenHeaders.referer).toBeUndefined();
        expect(seenHeaders.cookie).toBeUndefined();
        expect(seenHeaders["sec-fetch-site"]).toBeUndefined();
      } finally {
        await Promise.all([closeServer(relay), closeServer(upstream)]);
      }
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
    statement:
      "Secrets entered in the page live in page memory only: they are never saved with the session or written to browser storage, and reloading the page clears them.",
    because: "credentials are kept only in React state and excluded from IndexedDB persistence",
    check: async () => {
      expect(initialState().credential).toEqual({ kind: "gateway", value: "" });
      const persistenceSource = readFileSync(
        path.join(REPO_ROOT, "apps/browser/src/page/persistence.ts"),
        "utf8",
      );
      expect(persistenceSource).not.toMatch(/credential|localStorage|sessionStorage/u);
      const idb = await openSession("readme-limit-secrets", {
        environment: { indexedDB: new IDBFactory(), keyRange: IDBKeyRange },
      });
      try {
        const session = createPageSession(idb);
        await session.save({ turns: [], sessionId: "s1" });
        const loaded = await session.load();
        expect(loaded).toEqual({ files: {}, turns: [], sessionId: "s1" });
      } finally {
        idb.disconnect();
      }
    },
  },
  {
    statement: "When using an Anthropic mode, no custom base URL is injected",
    because: "the CLI addresses Anthropic directly through the host relay in Anthropic auth modes",
    check: () => {
      const modes: readonly Credential[] = [
        { kind: "apiKey", value: "sk-ant-api03-test" },
        { kind: "oauthToken", value: "sk-ant-oat01-test" },
        { kind: "authToken", value: "bearer-test" },
        { kind: "signIn", value: "" },
      ];
      for (const credential of modes) {
        const checked = validateOptions(defaultOptions, { credential });
        if (!checked.ok) throw new Error(checked.message);
        const built = buildScenario({
          prompt: "hi",
          options: checked.value,
          files: {},
          sessionId: null,
          origin: "http://127.0.0.1:5173",
        });
        expect(built.env["ANTHROPIC_BASE_URL"]).toBeUndefined();
      }
    },
  },
  {
    statement: "they never touch IndexedDB or a sandbox agent's disk.",
    because: "withHeldFiles keeps login credentials in an in-memory overlay off the backing store",
    check: async () => {
      const idb = await openSession("readme-limit-held", {
        environment: { indexedDB: new IDBFactory(), keyRange: IDBKeyRange },
      });
      try {
        const encoder = new TextEncoder();
        const locations = heldLocations({}, "/home/user");
        const wrapped = await withHeldFiles(idb, locations, {});
        const credPath = "/home/user/.claude/.credentials.json";
        const profilePath = "/home/user/.config/anthropic/credentials/default.json";
        await wrapped.fs.writeFile({ path: credPath, data: encoder.encode("secret"), flag: "w" });
        await wrapped.fs.writeFile({ path: profilePath, data: encoder.encode("token"), flag: "w" });

        await expect(idb.fs.stat({ path: credPath, follow: true })).rejects.toThrow();
        await expect(idb.fs.stat({ path: profilePath, follow: true })).rejects.toThrow();
      } finally {
        idb.disconnect();
      }
    },
  },
  {
    statement: "with none of the page's defaults or automatic resumption.",
    because: "exact mode omits default print flags, default env vars, and --resume",
    check: () => {
      const checked = validateOptions(
        { ...defaultOptions, flags: "doctor", env: "" },
        { exact: true },
      );
      if (!checked.ok) throw new Error(checked.message);
      const built = buildScenario({
        prompt: "hi",
        options: checked.value,
        files: {},
        sessionId: "existing-session-id",
        origin: "http://127.0.0.1:5173",
        exact: true,
      });

      expect(built.args).toEqual(["hi", "doctor"]);
      expect(built.env["DISABLE_AUTOUPDATER"]).toBeUndefined();
      expect(built.env["DISABLE_TELEMETRY"]).toBeUndefined();
      expect(built.env["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"]).toBeUndefined();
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
    statement: "The agent reads its token from `SANDBOX_AGENT_TOKEN` (never a CLI argument)",
    because: "command-line arguments are readable by other processes on the host",
    check: () => {
      const mainSource = readFileSync(
        path.join(REPO_ROOT, "apps/sandbox-agent/src/main.ts"),
        "utf8",
      );

      expect(mainSource).toContain('process.env["SANDBOX_AGENT_TOKEN"]');
      expect(mainSource).not.toMatch(/["']?token["']?\s*:\s*\{/u);
    },
  },
  {
    statement: "Without `--allow-net`, the agent refuses network calls",
    because:
      "the sandbox agent refuses every net capability call with EACCES unless allowNetwork is true",
    check: async () => {
      const root = mkdtempSync(path.join(tmpdir(), "readme-limits-net-"));
      const token = "readme-limits-token";
      const agent = await startSandboxAgent({ root, token, port: 0, allowNetwork: false });
      try {
        const transport = await connect(`ws://127.0.0.1:${String(agent.port)}`, { token });
        try {
          const remote = createRemoteProvider(transport);
          const caught = await remote.net
            .connect({ target: { kind: "tcp", host: "127.0.0.1", port: 9 } })
            .then(
              () => undefined,
              (error: unknown) => error,
            );
          expect(isProviderError(caught) && caught.data.code).toBe("EACCES");
        } finally {
          transport.close();
        }
      } finally {
        await agent.close();
        rmSync(root, { recursive: true, force: true });
      }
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
    statement: "packages never import from `apps/`, and no provider imports another provider.",
    because: "dependency boundaries are enforced by ESLint rules in eslint.config.ts",
    check: () => {
      const eslintConfig = readFileSync(path.join(REPO_ROOT, "eslint.config.ts"), "utf8");

      expect(eslintConfig).toContain("APP_BOUNDARY");
      expect(eslintConfig).toContain("PROVIDER_BOUNDARY");
      expect(eslintConfig).toContain('files: ["packages/**/*.{ts,tsx}"]');
      expect(eslintConfig).toContain('files: ["packages/provider-*/src/**/*.{ts,tsx}"]');
    },
  },
  {
    statement:
      "Lint rules in `apps/browser/src/page` forbid hand-written stylesheets, inline styles, and raw `button`, `input`, or `textarea` elements.",
    because: "the chat page uses vanilla-extract .css.ts modules and React Aria Components",
    check: () => {
      const eslintConfig = readFileSync(path.join(REPO_ROOT, "eslint.config.ts"), "utf8");
      const plainCss = trackedFiles().filter(
        (file) => file.startsWith("apps/browser/src/page/") && file.endsWith(".css"),
      );

      expect(eslintConfig).toContain('files: ["apps/browser/src/page/**/*.{ts,tsx}"]');
      expect(eslintConfig).toContain("button|input|textarea");
      expect(eslintConfig).toContain("assignInlineVars");
      expect(plainCss).toEqual([]);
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
    statement: "while Unix sockets stay process-local and non-loopback raw sockets are refused.",
    because: "the net shim exposes only loopback ports and refuses non-loopback raw connections",
    check: async () => {
      const exposed: number[] = [];
      Reflect.set(globalThis, "__LOOPBACK_EXPOSE", (port: number) => {
        exposed.push(port);

        return () => undefined;
      });
      try {
        const unix = net.createServer();
        await new Promise<void>((resolve) => {
          unix.listen("/tmp/readme-limits-local.sock", resolve);
        });
        unix.close();
        expect(exposed).toEqual([]);
      } finally {
        Reflect.set(globalThis, "__LOOPBACK_EXPOSE", undefined);
      }

      const error = await new Promise<{ code?: string }>((resolve) => {
        const socket = net.connect({ host: "93.184.216.34", port: 80 });
        socket.once("error", (caught: Readonly<{ code?: string }>) => {
          resolve(caught);
        });
      });
      expect(error.code).toBe("ECONNREFUSED");
    },
  },
  {
    statement:
      "Because the browser runtime provides no OS keychain, Claude Code cannot store an MCP client secret or registered OAuth client",
    because:
      "neither a keychain binary (security, secret-tool) nor a native keychain package is provided by the shims",
    check: () => {
      const base = vfsDirectory();
      expect(shell("security find-generic-password", base).status).toBe(127);
      expect(shell("secret-tool lookup service claude", base).status).toBe(127);

      const manifests = trackedFiles().filter((file) => path.basename(file) === "package.json");
      const withKeychain = manifests.filter((file) =>
        /"keytar"|"@napi-rs\/keyring"/u.test(readFileSync(path.join(REPO_ROOT, file), "utf8")),
      );
      expect(withKeychain).toEqual([]);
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
  {
    statement: "No open-source licence is currently granted (all rights reserved).",
    because: "the repository ships no licence file and declares no open-source licence",
    check: () => {
      const licenceFiles = trackedFiles().filter((file) =>
        /(?:^|\/)licen[cs]e(?:\.[^/]+)?$/iu.test(file),
      );
      const manifests = trackedFiles().filter((file) => path.basename(file) === "package.json");
      const licensed = manifests.filter((file) =>
        /"license"\s*:/u.test(readFileSync(path.join(REPO_ROOT, file), "utf8")),
      );

      expect(licenceFiles).toEqual([]);
      expect(licensed).toEqual([]);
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
