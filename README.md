# isomorphic-claude

> [!WARNING]
> **Unofficial, unsupported experiment.** This repository is not affiliated with, endorsed by, or supported by Anthropic. It does not contain or distribute any Anthropic-owned code, binaries, assets, or modified copies of them; it holds only the original compatibility shim, build tooling, server, and chat UI written here. This software is provided "as is", without warranty of any kind, and you use it entirely at your own risk, including compliance with Anthropic's terms (see [Terms and sharing](#terms-and-sharing)).

A compatibility experiment that runs Claude Code's published JavaScript inside a browser page on a Node and Bun compatibility shim, with a React chat UI and optional terminal in front of it. The page downloads whichever published Claude Code release you choose from the npm registry and turns it into a browser bundle locally in your own browser; nothing of Claude Code is stored in this repository.

This project is for engineers experimenting with running Node and Bun CLIs in a browser sandbox, isolating agent tool execution behind a pluggable provider boundary, or inspecting how Claude Code behaves on a custom runtime.

## Quick start

**Prerequisites:** Node.js 22.18 or later (or 24+) and pnpm 12. Claude Code itself is downloaded by the page at run time, so it does not need to be installed locally.

Install dependencies and start the development server:

```sh
pnpm install
pnpm run dev
```

Vite serves the page at `http://127.0.0.1:5173/` with hot reload, the cross-origin isolation headers the shim requires, and the guarded server relays. Open that URL in a browser, pick a Claude Code version, configure either a local Anthropic Messages API gateway (default port `18081`) or your own Anthropic credentials (see [Authentication](#authentication)), and send a message. Because each Claude Code platform package is around 160 MB compressed, the first load of a version takes a moment while the page downloads, extracts, bundles, and smoke tests it; subsequent visits reuse the cached bundle in browser storage. Without credentials or a gateway, run `pnpm run storybook` to explore the UI components or `pnpm run e2e` to run the full page in headless Chromium against scripted mock servers.

To build and preview the static bundle locally without hot reload:

```sh
pnpm run build:page        # writes apps/browser/dist/page
pnpm run preview           # serves the built page at http://127.0.0.1:4173/ with the same headers and relays
```

To run the standalone Node server directly without Vite (after `pnpm run build:page`; `BUNDLE_DIR` is required by the server entry point and is only used when serving a prebuilt bundle from `pnpm run build:bundle`):

```sh
HOST=127.0.0.1 PORT=18795 PAGE_DIR=apps/browser/dist/page BUNDLE_DIR=apps/browser/dist node apps/browser/src/server/main.ts
```

`pnpm start` is a convenience script for a personal setup that pairs an SSH tunnel to a remote gateway (`ssh -N -L 127.0.0.1:18081:127.0.0.1:8081 spark`) with the standalone server (`PORT` and `GATEWAY_LOCAL_PORT` override the local ports). Run `pnpm start --dry-run` to inspect the exact commands without starting them.

### Cloudflare Pages (hosted Anthropic relay)

To build and deploy the static bundle with a same-origin Cloudflare Pages `/relay` Worker (so Anthropic API keys, `claude setup-token` OAuth tokens, and bearer tokens work without direct-browser CORS rejections or a custom **relay url**):

```sh
pnpm run build:cf-pages    # writes apps/browser/dist/cf-pages (with _worker.js, _headers, _routes.json)
wrangler pages project create isomorphic-claude --production-branch main --force  # first time only
wrangler pages deploy apps/browser/dist/cf-pages --project-name isomorphic-claude --branch main
```

Cloudflare Pages sets `x-claude-relay: remote` alongside cross-origin isolation headers: same-origin requests under `/relay/https/<anthropic-host>` proxy to Anthropic hosts (`anthropic.com`, `claude.ai`, `claude.com`) over HTTPS, while loopback `/gw` gateways and `/loopback` bridges remain disabled (use the local server or configure a custom **relay url** in **Advanced** for those). By contrast, purely static hosts such as GitHub Pages omit `x-claude-relay` and send direct browser requests unless a custom **relay url** is configured.

When a `CLOUDFLARE_API_TOKEN` repository secret (`Account > Cloudflare Pages: Edit` on the target Cloudflare account) is configured, [.github/workflows/ci.yml](.github/workflows/ci.yml) automatically builds and deploys `apps/browser/dist/cf-pages` to Cloudflare Pages on pushes to `main`.

## Terms and sharing

Anthropic's terms bar reverse engineering, decompiling, or duplicating its services and require the Claude Code binary to be unmodified and run as published when offered in a product (the consumer and commercial terms and the Claude Code legal and compliance page). Turning a published release into a browser bundle sits inside that restriction, so:

- the extracted modules, the built bundle and every Claude Code asset are never committed, pushed, put in an issue, or shared; the page builds them in the visitor's browser and keeps them in that browser's own storage, and the Node-side test scripts build theirs under the git-ignored `dist/` and `extract/` directories;
- nothing built here ships, is published or is offered to anyone else without Anthropic's permission;
- this repository holds only the shim, the build tooling, the server, and the chat page written here.

CI is the one exception, and only for the end-to-end jobs: on the runners, the page downloads a pinned Claude Code release from the npm registry through a local mirror started by the scripts and builds the bundle in a headless browser, while the Node-side scripts build one from a pinned install. CI caches only the downloaded tarball, that install, and the browser; any bundle and everything extracted stay in the browser or on the runner and are never cached, uploaded as an artifact or printed.

## How it works

The page picks a Claude Code version at run time, applies the shims in the browser, caches the result per version, and runs it in an isolated runner frame:

1. **Version discovery and extraction:** The version control lists releases on the registry (`https://registry.npmjs.org` unless the registry field names another) that carry a platform package. The first message loads the chosen version: the page downloads that platform package's tarball, reads the module graph out of its Bun standalone executable (Mach-O or ELF), bundles it with `esbuild-wasm`, and smoke tests the bundle by booting it. Because only the JavaScript is read, the chosen platform package need not match your host OS. Query parameters can pre-select the choice (`?version=2.1.9&registry=<url>&platform=<package>`).
2. **Shimming and mechanical rewrites:** The bundling plugin (also used by `pnpm run build:bundle` for the Node-side test scripts) redirects every Node built-in the CLI imports (`fs`, `child_process`, `crypto`, `net`, `os`, and the rest) to `packages/node-shims/src/shims` and applies three mechanical rewrites to the CLI's text (`import.meta.require`, `import.meta.dir`, and `import.meta.dirname`). Multi-chunk releases in the browser bypass `esbuild-wasm` linking and load directly as native browser ES modules on demand through `coi-serviceworker.js` using `es-module-lexer`. Nothing else in the CLI's code is changed.
3. **Browser execution:** A runner frame sets `process` (arguments, environment, working directory) and a seed file tree, then loads the built bundle on the browser's own JavaScript engine. File access targets an in-memory or IndexedDB tree, commands run through JavaScript implementations (a mini shell, a ripgrep subset, and coreutils), and model requests leave via `fetch` to the page's own origin. Node's `vm` contexts run as realms of QuickJS compiled to WebAssembly, loaded before the bundle, because a browser thread cannot create a second realm of its own engine. The process presents itself as Claude Code's standalone executable (`Bun.isStandaloneExecutable`) at `/home/user/.local/bin/claude` (`process.execPath`), which Claude Code spawns as `rg` for its embedded ripgrep (routed to the JS ripgrep subset).
4. **Server headers and relays:** Both `apps/browser/src/server` and the Vite plugin (`apps/browser/src/server/vite-plugin.ts`) serve the page with cross-origin isolation headers and expose four guarded endpoints:

| Endpoint                        | Purpose                                                                                              | Guard and policy                                                                  |
| ------------------------------- | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `/gw/<port>`                    | Relays HTTP requests to a local model gateway                                                        | Loopback (`127.0.0.1`) only, ports `1024` to `65535`                              |
| `/agent/<port>`                 | Relays a WebSocket to a local `apps/sandbox-agent` instance                                          | Loopback only, ports `1024` to `65535`, same origin only                          |
| `/loopback/<port>`              | Listens on `127.0.0.1:<port>` while the page's WebSocket stays open so OAuth callbacks reach the CLI | Loopback only, ports `1024` to `65535`, same origin only                          |
| `/relay/<scheme>/<host>/<path>` | Relays outbound HTTP/HTTPS requests from the CLI                                                     | Same origin only, never reaches its own port, refuses disallowed hosts with `403` |

The `/relay` allow-list is controlled solely by the server: Anthropic's hosts (`anthropic.com`, `claude.ai`, `claude.com`, and subdomains) over HTTPS and loopback ports `1024` to `65535` are always admitted; additional host suffixes can be passed as a comma-separated list in `RELAY_HOSTS`, or every host can be admitted with `RELAY_ANY_HOST=1`. The relay strips the browser's `origin`, `referer`, `cookie`, and `sec-` headers, sets no cookie on the page's origin, and keeps redirects on the relay; requests made through Node's `http` and `https` shims send `x-relay-redirect: manual` so Node's client receives redirects unfollowed, matching Node behaviour.

### Versions and caching

Built bundles are cached in the browser's origin private file system (OPFS) keyed by Claude Code version and a hash of the shim sources and bundler. Any change to the shims or bundler invalidates stale builds and removes entries from earlier builds. Verified downloaded executables are also cached in OPFS independently of the shim hash (keeping recent binaries within a bounded 500 MB and two-release budget, always retaining the newest download) so app updates or build retries skip the download and only re-patch locally. Revisiting a cached version skips downloading and bundling, though it still runs the boot smoke test. A version that cannot be loaded is not replaced by another: the status reports the failing stage and message, and choosing another version or sending again retries. The version control shows the combined OPFS cache size (`Cache`) and a **Clear cache** action that removes cached executables and built bundles (and clears mounted Service Worker modules) without touching stored sessions.

## Using the page

### Authentication

By default, when served with the local relay, runs talk to a local Anthropic Messages API gateway on the port named in the **gateway port** field (default `18081`; set the **model** and **effort** fields to values your gateway accepts, or pick one of the model presets). On static hosting without a relay, the page starts in **API key** mode instead of offering loopback gateway mode. Switching from **Local gateway** to another auth mode hides the **gateway port** field and clears the default gateway model automatically so Anthropic requests do not inherit the local preset:

| Mode                           | Behaviour                                                                                                                                                                            |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Local gateway** (`gateway`)  | Routes requests through `/gw/<port>` to a local gateway (shown when a local or custom relay is configured)                                                                           |
| **API key** (`apiKey`)         | Passes the masked secret as `ANTHROPIC_API_KEY`                                                                                                                                      |
| **OAuth token** (`oauthToken`) | Passes a token minted by `claude setup-token` as `CLAUDE_CODE_OAUTH_TOKEN`                                                                                                           |
| **Auth token** (`authToken`)   | Passes a bearer token as `ANTHROPIC_AUTH_TOKEN`                                                                                                                                      |
| **Sign in** (`signIn`)         | Sets no credential so Claude Code uses your typed env vars (`ANTHROPIC_BASE_URL`, `ANTHROPIC_PROFILE`, federation/org tokens), an `apiKeyHelper` in settings, or a `claude.ai` login |

Secrets entered in the page live in page memory only: they are never saved with the session or written to browser storage, and reloading the page clears them. When using an Anthropic mode, no custom base URL is injected so the CLI addresses Anthropic directly (preserving feature flags, request compression, and its first-start checks against `api.anthropic.com` and `platform.claude.com`, routed through `/relay` when available). On static hosting, entering an optional **relay url** inside **Advanced** persists it in `localStorage` and routes gateway, OAuth, and Anthropic API calls through that relay server; leave it blank for direct browser requests. The **Test** button beside the auth selector probes `GET /v1/models` (or `/gw/<port>/v1/models`) immediately without downloading or patching Claude Code, surfacing organisation CORS blocks on static hosting. The page is for your own use under your own credentials; the restrictions in [Terms and sharing](#terms-and-sharing) still apply.

### Signing in with `claude.ai`

You can sign in interactively with `claude auth login`:

1. Enable **Exact arguments** and **Terminal**.
2. Enter `auth login` in the flags field (optionally `--claudeai` or `--console`) and send with no prompt.
3. Open the printed sign-in URL in another browser tab, sign in, and paste the returned code back at `Paste code here if prompted`.

When login completes, the page keeps `.credentials.json` (plus sibling files sharing that prefix and any files under `credentials/` in `ANTHROPIC_CONFIG_DIR` or `~/.config/anthropic`) in tab memory only. Each subsequent run receives those files in memory alongside its session or sandbox files and hands updated credentials back on exit; they never touch IndexedDB or a sandbox agent's disk. Stopping a run discards updates, and reloading the page clears the login. Select `signIn` for runs that should use this login, as the other auth modes set an environment credential that takes precedence.

Interactive `/login` and `claude auth login` on the local server set `$BROWSER` to show an in-page sign-in banner beside clickable wrapped terminal links; static hosting (such as GitHub Pages) cannot run OAuth `/login` because Anthropic's OAuth endpoints disallow cross-origin browser requests.

### Execution modes and flags

- **Default print mode:** Passes `-p`, the prompt, `--output-format stream-json --verbose --include-partial-messages`, `--model <model>`, `--allowedTools "Read Edit Write Grep Glob Bash"`, `--permission-mode acceptEdits`, and `--resume` with the session id, plus `ANTHROPIC_MODEL`, `ANTHROPIC_SMALL_FAST_MODEL`, `CLAUDE_CODE_EFFORT_LEVEL`, `DISABLE_AUTOUPDATER`, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, and `DISABLE_TELEMETRY`. Typed environment variables override these defaults; leaving the model field empty omits `--model` so a typed `ANTHROPIC_MODEL` stands; flags owned by the page are rejected as extra flags.
- **Exact arguments:** Passes only your prompt (if any) and typed flags as `argv`, and only the shim's home, `PATH`, terminal, typed variables, and selected credential as the environment, with none of the page's defaults or automatic resumption. Use this for subcommands such as `doctor` or custom print flags.
- **SDK host:** Runs the page as an Agent SDK host: `stdin` stays open, the page writes an `initialize` request and prompt as stream-json lines, and subsequent messages go to the same running process as new turns. In default mode it passes `-p --input-format stream-json --permission-prompt-tool stdio`; in exact mode your typed flags must enable stream-json input. Permission requests (`can_use_tool`) show inline **Allow** and **Deny** controls, an in-process `page` MCP server exposes a `notify` tool, and a registered Notification hook displays CLI notifications in the page. **End input** closes `stdin` cleanly.
- **Terminal:** Starts an interactive session in an `@xterm/xterm` terminal, backed by a JavaScript implementation of `Bun.ant.CellSegmenter` (`packages/node-shims/src/bun/cell-segmenter.ts`). Turns written to Claude Code's session log sync back into the transcript when you switch Terminal off, and the next printed message resumes the same conversation (except in Exact arguments mode).
- **Time limit:** Every mode honours the minutes set in the limit field inside **Advanced**; leaving it empty lets the run continue until it exits or you press **Stop**.
- **Advanced options and workspace:** Collapsible under **Advanced** (`Options`), this panel holds **effort**, **limit (min)**, **extra flags**, **extra env**, **relay url**, **registry**, **platform**, **Exact arguments**, and **SDK host**, showing a badge count whenever any setting differs from its default. The transcript renders Markdown replies (headings, lists, inline code, tables, and fenced code blocks with copy buttons) and starter prompts when empty; the `/work` file tree lets you expand, copy, download, create, edit, and delete files in memory sessions with modified indicators; and the header includes a **Theme** button cycling light and dark schemes.

### Sessions and tabs

A session stores a conversation's turns, files, and Claude Code resume id. Its name comes from the `session` query parameter (`?session=name`, defaulting to `default`). Multiple tabs opened to the same session name share state live through IndexedDB without a reload, and either tab can send the next message.

Choosing **New session** creates a separate session in the same tab and parks the previous one without stopping it: each parked run continues in its own runner frame, shows its status in the switcher, and restores its view (including buffered terminal output) when selected again. A run also continues while its browser tab is hidden behind another tab (`pnpm run e2e:hidden-tab` verifies this in Chrome on a virtual display). Runs end when the CLI exits, when **Stop** is clicked while the session is shown, when the tab reloads or closes, or when the server stops; reloading or closing a tab preserves stored session history and files so the next message resumes the conversation. A tab's in-memory `claude.ai` login is shared across sessions in that tab. Interactive terminals and SDK host runs accept input only while their session is active.

## Running tools in a VM or container

The CLI's tools execute wherever the active provider runs. To execute tools inside a VM, container, or local directory instead of the browser's in-memory file system, run `apps/sandbox-agent` there and connect from the page's `remote` machine control (no VM is started, managed or addressed by anything here):

```sh
SANDBOX_AGENT_TOKEN="<secret>" node apps/sandbox-agent/src/main.ts --root /path/to/workspace --port 9000 --allow-exec --allow-net --cwd /path/to/workspace
```

The agent reads its token from `SANDBOX_AGENT_TOKEN` (never a CLI argument) and prints `{"port": <n>}` once listening. The page server relays `/agent/<port>` to loopback, sending the token in the WebSocket's first message rather than the URL, and the run inherits its working directory, home, temp directory, and `PATH` from the agent.

- **`--allow-exec`:** Permits tools to spawn real programs (`bash`, `git`, `rg`, hooks, stdio MCP servers). Background processes return immediately, stream output by cursor, accept input and signals, enforce `--max-processes` (dropping unread output past a bound with a drop notice), and are terminated when the client disconnects.
- **`--allow-net`:** Routes outbound requests from the CLI through the agent machine's own Node `net`, `tls`, `http`, and `https` stack (using its DNS, routes, proxy settings, custom CA/client certificates, and `tls.rootCertificates` / `tls.getCACertificates`) rather than the page server's `/relay` endpoint. Without `--allow-net`, the agent refuses network calls and requests continue using the page server's host relay.
- **Sandbox prerequisites:** The sandbox is never a Windows machine (provider paths are POSIX and Windows is left unsupported by decision). Provide a POSIX host or container with Node.js, `bash`, `git`, and ripgrep (`rg`), plus `bubblewrap` (`bwrap`) on `PATH` inside the agent root on Linux when `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` is enabled. `packages/provider-remote` also speaks the same newline-delimited JSON protocol over any duplex stream (such as SSH stdin/stdout).

## Architecture and layout

The repository is a bare-root pnpm workspace. Every workspace package is marked `private: true` (nothing is published to a package registry). ESLint rules enforce the dependency boundaries: packages never import from `apps/`, and no provider imports another provider.

| Path                          | Role                                                                                                                                   |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/browser`                | Chat page (`src/page`), server and Vite relay plugin (`src/server`), CLI scripts (`src/cli`), browser harness, and E2E drivers (`e2e`) |
| `apps/sandbox-agent`          | WebSocket server exposing `provider-node` from a host, VM, or container                                                                |
| `packages/node-shims`         | Node and Bun API compatibility layer and browser entry point                                                                           |
| `packages/claude-runtime`     | Bundle builder, runtime npm version loader, runner frame, frame protocol, smoke test, and shared test helpers                          |
| `packages/providers-contract` | Async, versioned, Zod-validated tool-provider contract, wire protocol, and executable conformance suite                                |
| `packages/provider-memory`    | In-memory POSIX file system and JavaScript shell, coreutils, and ripgrep subset                                                        |
| `packages/provider-idb`       | IndexedDB-backed file system provider for reload persistence and lock-free multi-tab session sharing                                   |
| `packages/provider-opfs`      | Origin Private File System provider with `SyncAccessHandle` worker and cross-tab locks                                                 |
| `packages/provider-fsa`       | Local directory File System Access handle provider and `/work` overlay mount composition                                               |
| `packages/provider-node`      | Real-machine provider confining file access to a root directory with `bash`, Seatbelt/bwrap sandboxing, and optional network access    |
| `packages/provider-remote`    | Client provider over WebSocket or duplex stream, using a worker and `SharedArrayBuffer` bridge for synchronous Node shims              |
| `packages/provider-unkernel`  | Opt-in Unkernel Linux 7.x Dedicated Worker execution provider (JSPI-gated, offline by default, 9p mount coherency, `vmFetch`)          |
| `packages/wasm-tools`         | In-browser Wasm/JS coding tools (`isomorphic-git`, `ripgrep`-wasm, `esbuild-wasm`, QuickJS) over any `providers-contract` tree         |
| `packages/preview-sandbox`    | Framework-free opaque `<iframe sandbox="allow-scripts">` preview host over revocable `MessageChannel` broker and WebMCP                |
| `packages/isobox`             | Unified `createIsobox({ storage, runtime, policy })` facade composing browser storage, Wasm tools, Unkernel, remote, and previews      |

### UI stack and Storybook

The chat page uses React 19, `@mantine/core`, `@mantine/hooks`, `@mantine/vanilla-extract`, and `@vanilla-extract/css` (Mantine theme, `themeToVars` tokens, and light/dark CSS variables in `apps/browser/src/page/theme.ts`, layout styles in `apps/browser/src/page/page.css.ts`). Lint rules in `apps/browser/src/page` forbid hand-written stylesheets, inline styles, and raw `button`, `input`, or `textarea` elements. Controls live in `apps/browser/src/page/controls` and page chrome in `apps/browser/src/page/shell`.

Every control and piece of page chrome has a Storybook story:

```sh
pnpm run storybook         # serves stories at http://127.0.0.1:6006 (toolbar toggles light/dark/system)
pnpm run build:storybook   # writes static build to apps/browser/storybook-static/
```

## Checks and testing

Run static checks and unit tests locally:

```sh
pnpm run verify            # typecheck, eslint (--max-warnings 0), and vitest unit tests (jsdom for DOM tests)
pnpm run format:check      # prettier check
```

End-to-end scripts drive either headless Chromium or a worker thread against the built page and real Claude Code releases (`CLAUDE_CODE_VERSION` selects the version, defaulting to `latest`; `E2E_REGISTRY` overrides the registry mirrored locally; `E2E_NPM_CACHE` caches downloaded tarballs):

| Script                          | What it verifies                                                                                                                                                                                                      |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm run e2e`                  | Built page in headless Chromium against scripted mock servers (builds `dist/page` if missing)                                                                                                                         |
| `pnpm run e2e:terminal`         | Interactive terminal flow: connectivity checks, first-start dialogs, message/reply, status panel, `/exit`                                                                                                             |
| `pnpm run e2e:credentials`      | API key and token header delivery against a mock Anthropic API, zero credential persistence, gateway fallback                                                                                                         |
| `pnpm run e2e:versions`         | Synthetic registry listing, version selection, OPFS build caching, and stage-specific failure reporting                                                                                                               |
| `pnpm run e2e:effects`          | Printed and SDK-host runs exercising CLI settings, limit comparisons, and timing cases (`EFFECT_SLICE`, `LIMIT_SLICE`, `LONG_SLICE`, `EFFECT_ONLY`, `EFFECT_WITHOUT=1`)                                               |
| `pnpm run e2e:terminal-effects` | Interactive terminal settings, control sequences, and limit cases (`TERMINAL_SLICE`, `TERMINAL_WITHOUT=1`)                                                                                                            |
| `pnpm run e2e:remote`           | CLI bundle in a worker thread against `apps/sandbox-agent`: audits and invokes every machine-touching tool (`Bash`, `Read`, `Write`, `Edit`, `Glob`, `Grep`, `NotebookEdit`, `Skill`, `Monitor`, worktree, stdio MCP) |
| `pnpm run e2e:remote-effects`   | Settings that only act on real programs through `provider-remote` (stdio MCP ordering/env, concurrent auth-refresh locking, channels)                                                                                 |
| `pnpm run e2e:machine`          | Built page connected to `apps/sandbox-agent` over a temp git repo (`MACHINE_ONLY` filters cases; needs `git`, `rg`, and `bwrap` on Linux)                                                                             |
| `pnpm run e2e:calls`            | Audits Node shim calls (`fs`, `fs/promises`, `child_process`, `os`, `process`) against expected coverage                                                                                                              |
| `pnpm run e2e:sessions`         | Concurrent sessions in one tab, parked runs finishing in the background, and session isolation                                                                                                                        |
| `pnpm run e2e:storage`          | IndexedDB persistence across reloads and multi-tab synchronisation                                                                                                                                                    |
| `pnpm run e2e:hidden-tab`       | Run completion in a hidden Chrome tab on a virtual display                                                                                                                                                            |
| `pnpm run e2e:bundle-facts`     | Checks recorded facts in `packages/claude-runtime/env-vars-coverage.json` against a local `pnpm run build:bundle` output without printing bundle text                                                                 |
| `pnpm run coverage:docs`        | Fetches live upstream Claude Code docs and compares their env vars and flags against the committed manifest (exits non-zero on upstream drift)                                                                        |

CI runs typecheck, lint, format check, unit tests, Storybook build, commitlint, actionlint, and the E2E suite.

## Known limits

- **In-memory default machine:** Without a sandbox agent, there is no real shell, git, node or network: the CLI sees `/work` in memory/IndexedDB and reaches remote hosts only through `fetch` via `/relay`. Listening TCP servers work inside the process (`packages/node-shims/src/shims/loopback.ts`) and bind `127.0.0.1:<port>` through `/loopback/<port>` while connected (so `localhost:<port>/callback` OAuth redirects reach the CLI), while Unix sockets stay process-local and non-loopback raw sockets are refused.
- **MCP OAuth secure storage:** Because the browser runtime provides no OS keychain, Claude Code cannot store an MCP client secret or registered OAuth client; an MCP server's OAuth flow reaches the CLI callback and stops at token exchange.
- **Printed permissions:** Default printed runs pass `--permission-mode acceptEdits` and `--allowedTools`, so any tool call that would prompt is refused unless overridden by a typed `--permission-mode`. Use **SDK host** for inline Allow/Deny prompts or **Terminal** for interactive prompts and slash commands.
- **Interactive telemetry/traffic variables:** Starting an interactive terminal run with both `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` and `DISABLE_TELEMETRY` emptied draws nothing.
- **Upstream release drift:** A Claude Code release can use something of Node or Bun that the shims do not provide, since what a release uses is Anthropic's choice and is known only once published. The boot smoke test catches startup incompatibilities and reports the failing stage; features used later fail at the call site.

## Next steps

- Browse UI components in isolation with `pnpm run storybook`.
- Run the test and lint suite with `pnpm run verify`.
- Connect a real workspace or container using [Running tools in a VM or container](#running-tools-in-a-vm-or-container).

## Support

This is an unsupported personal experiment. If you hit a bug in the shim or want to leave a note, you can open an issue at <https://github.com/Mearman/isomorphic-claude/issues>, though there is no guarantee of response or support.

## Licence

No open-source licence is currently granted (all rights reserved). None of the packages in this workspace are published, and the repository distributes no Anthropic code (see [Terms and sharing](#terms-and-sharing)).
