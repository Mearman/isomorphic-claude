# isomorphic-claude

A private compatibility experiment: Claude Code's JavaScript running in a browser page, on a Node compatibility shim, with a chat page in front of it. The code that runs is the published Claude Code release a person picks on the page: the page downloads it from the npm registry and turns it into a browser bundle in their own browser. Nothing of Claude Code's is stored in this repository.

## Terms and sharing

This repository is private and stays private. Anthropic's terms bar reverse engineering, decompiling or duplicating its services and require the Claude Code binary to be unmodified and run as published when it is offered in a product (the consumer and commercial terms and the Claude Code legal and compliance page). Turning a published release into a browser bundle sits inside that restriction, so:

- the extracted modules, the built bundle and every Claude Code asset are never committed, pushed, put in an issue or shared; the page builds them in the visitor's browser and keeps them in that browser's own storage, and the Node-side test scripts build theirs under the git-ignored `dist/` and `extract/`;
- nothing built here ships, is published or is offered to anyone else without Anthropic's say-so;
- the repository holds only the shim, the build tooling, the server and the chat page, written here.

CI is the one exception, and only for the end-to-end job: on the repository's own runners the page downloads a pinned Claude Code from the npm registry through a mirror the scripts start and builds the bundle in a headless browser, and the two scripts that run a bundle without a browser build one from a pinned install of it. CI caches only the downloaded tarball, that install and the browser. A bundle and everything extracted stay in the browser or on the runner, and are never cached, uploaded as an artifact or printed.

## How it works

The page picks a Claude Code version at run time, applies the shims to it in the browser, caches the result per version and runs it in the browser:

1. The version control lists the releases of the registry (`https://registry.npmjs.org` unless the registry field says another) that carry a package for the chosen platform, and the first message loads the chosen one: the page downloads that platform package's tarball, reads the module graph out of its Bun standalone executable (Mach-O and ELF), bundles it with esbuild-wasm, and smoke tests the bundle by booting it. The platform package is read only for its JavaScript, so it need not match the machine. An address can name the choice (`?version=2.1.9&registry=<url>&platform=<package>`).
2. The bundling step (the same plugin runs in `pnpm run build:bundle`, which the Node-side test scripts use) redirects every Node built-in the CLI imports (`fs`, `child_process`, `crypto`, `net`, `os` and the rest) to the modules in `packages/node-shims/src/shims`, and makes three mechanical rewrites to the CLI's text (`import.meta.require`, `import.meta.dir` and `import.meta.dirname`). Nothing else in the CLI's code is changed.
3. In the page, a runner frame sets `process` (arguments, environment, working directory) and a seed file tree, loads the bundle the page built, and the CLI runs on the browser's own JavaScript engine. File access goes to an in-memory tree, programs run as small JavaScript implementations (a mini shell, a ripgrep subset, the coreutils), and model calls go out through `fetch` to the page's own origin.
4. The server (`apps/browser/src/server`) serves the page with the cross-origin isolation headers the shim needs, relays `/gw/<port>` to a gateway on this machine, loopback only, ports 1024 to 65535, relays `/anthropic` to the Anthropic API and relays `/platform-hello` to the connectivity address of `platform.claude.com`.

### Versions and the cache

A built bundle is cached in the browser's origin private file system (OPFS) per version and per build of the shims: the cache key carries a hash of the shim sources and the bundler, so a change to either never serves a bundle made by the old code, and storing a bundle removes the entries of other builds. A later visit to a cached version downloads and bundles nothing; it still smoke tests the bundle before it runs. A version that cannot be loaded is not replaced by another: the status names the stage that failed and its message, and picking another version, or sending again, loads again. A release is large (the platform packages are on the order of 160 MB compressed), so the first load of a version takes a while.

## Layout

The repository is a pnpm workspace with a bare root. `apps/browser` is Claude Code in a browser tab: the chat page (`src/page`), the server (`src/server`), the CLI scripts (`src/cli`), the browser harness and the end-to-end drivers (`e2e`). `packages/node-shims` is the Node API surface the CLI runs against (the shims, the Bun shim and the browser entry). `packages/claude-runtime` builds and runs the CLI on those shims: the bundle build, the run-time loading of a chosen version, the process host (the runner frame, the frame protocol, the scenario and the smoke frame) and the test helpers they share. The packages are private, like the repository, and import nothing from an app; a lint rule fails the build if one does. The shims reach files, programs and facts about the host through a tool provider (`packages/providers-contract`): async, versioned operations validated with Zod, with an executable conformance suite that every provider passes. `packages/provider-memory` is the in-memory file system and JavaScript shell the browser runs on, `packages/provider-node` is a real machine (files confined to a root, programs through `bash`), and `packages/provider-remote` is a client of the same contract over a WebSocket, with a worker and shared-memory bridge that gives the synchronous shims their synchronous calls over it. `apps/sandbox-agent` serves a node provider from inside a VM or container (the token comes from `SANDBOX_AGENT_TOKEN`, never an argument). A provider imports no other provider; a lint rule fails the build if one does. Apps import a package by name (`claude-runtime/<directory>/<file>.ts`). The root scripts (`pnpm run build:bundle`, `e2e`, `dev` and the rest) run the app's scripts of the same name.

## UI stack

The chat page is React with vanilla-extract (`@vanilla-extract/css` and its Vite plugin) and React Aria Components (`react-aria-components`), the stack of Commodore's UI: a theme contract in `src/page/tokens.css.ts` (light and dark follow the system), one `.css.ts` file per area, and React Aria Components for every interactive element. There is no hand-written stylesheet, no inline style and no raw `button`, `input` or `textarea`; a lint rule enforces that in `src/page`. The controls live in `src/page/controls` and the page chrome in `src/page/shell`.

## Storybook

Every control and every piece of page chrome has a story. `pnpm run storybook` serves them on `127.0.0.1:6006`; `pnpm run build:storybook` writes the static build to `storybook-static/`. The toolbar switches the theme between light, dark and system.

## Use

Requires Node 22.18 or later and pnpm. Claude Code itself is downloaded by the page, so nothing needs installing for it.

```
pnpm install
pnpm run build:page        # writes apps/browser/dist/page
pnpm start                 # ssh forward to a model gateway, then the page server; prints the URL, opens no browser
```

`pnpm run dev` and `pnpm run preview` run the page under Vite with hot reload: a plugin in `apps/browser/src/server/vite-plugin.ts` gives it the isolation headers and the same guarded `/gw/<port>` relay.

### A real Anthropic account

By default a run reaches a model through the gateway. The auth control beside the gateway field switches it to your own Anthropic API key (`apiKey`) or to the token that `claude setup-token` mints for a Claude subscription (`oauthToken`). The secret is masked, is passed to the CLI only as `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`, and lives in page memory only: it is never saved with the session or written to a file, and reloading the page clears it. No base URL is set, so the CLI addresses the Anthropic API as it does outside the page and takes itself to be talking to Anthropic directly, with what it keeps for that route (its feature flags, request compression and the checks it makes of `api.anthropic.com`); the runner sends every request for an `https://api.anthropic.com/` address to the page's own `/anthropic` path, which the server relays to the Anthropic API (a fixed host, with the browser's origin, referer and cookies dropped). Nothing else is relayed: the browser makes a request for any other host as it is, and a service that does not allow the page's origin refuses it. On its first interactive start Claude Code checks that `api.anthropic.com` and `platform.claude.com` answer, whichever auth is chosen; the browser refuses the page both, so those two addresses go through the same server. The page is for your own use under your own credentials; the terms above still apply to anything beyond that.

### What the page passes

In its default mode the page passes the CLI `-p`, the prompt, `--output-format stream-json --verbose --include-partial-messages` (which it parses into the transcript), the model field as `--model`, `--allowedTools "Read Edit Write Grep Glob Bash"`, `--permission-mode acceptEdits` and `--resume` with the conversation's session, and sets `ANTHROPIC_MODEL` and `ANTHROPIC_SMALL_FAST_MODEL` to the model field, `CLAUDE_CODE_EFFORT_LEVEL` to the effort field, `DISABLE_AUTOUPDATER`, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` and `DISABLE_TELEMETRY`. A typed variable replaces any of these, an empty model field leaves the model out (so a typed `ANTHROPIC_MODEL` stands), and the page's own flags are refused as extra flags. The Exact arguments toggle beside Send passes only what you type: the prompt, when there is one, and the extra flags are the whole argument list, and the shim's home, path and terminal, the extra variables and the credential the whole environment, with none of the page's options, defaults or resumption. Type `-p` for a print run, `--output-format stream-json --verbose` for the transcript (other output shows as text), or a subcommand such as `doctor` with no prompt.

`pnpm start --dry-run` prints the two commands it would run. The gateway is whatever answers on the forwarded port; the page's gateway-port field and model field choose it. Set the effort field to a level the model's chat template accepts.

## Checks

- `pnpm run verify` runs typecheck, lint and the unit tests (the DOM tests use jsdom).
- The `E2E` job in CI runs every end-to-end script below on the runner fleet (a pinned Claude Code, which the browser scripts download through a mirror that keeps the tarball in `E2E_NPM_CACHE`, and a Chromium headless shell, all cached by the job) and is part of the required checks; the scripts run the same way on a developer machine. `CLAUDE_CODE_VERSION` names the version the page opens on (the registry's `latest` by default) and `E2E_REGISTRY` the registry the mirror reads.
- `pnpm run e2e` drives the built page in headless Chromium against scripted mock servers, with the real Claude Code the page downloads and builds. It builds the page when `dist/page` is missing.
- `pnpm run e2e:terminal` starts an interactive run from the page and drives its terminal as a person would: the connectivity check on each credential, the first-start dialogs, a message and its reply, the status panel and `/exit`.
- `pnpm run e2e:credentials` checks, against a mock standing in for the Anthropic API, that a key and a token typed on the page arrive as the right headers, that no stored database or web storage holds either, and that the gateway path still works.
- `pnpm run e2e:versions` serves synthetic Claude Code versions from a fake registry and checks that the page lists them, loads the one picked, caches each build per version (a new tab on a cached version downloads nothing) and names the stage that failed for each way a load can fail.
- `pnpm run e2e:remote` runs the CLI bundle in a worker thread whose shims call a provider in another process: a sandbox agent over a real temporary directory. It lists every tool the CLI offers the model and classifies each as touching the agent's machine or not, failing on a name it does not know, and calls every one that does: Bash (in the foreground, in the background, past its timeout, and stopped as a background task), Read, Write, Edit, Glob, Grep, NotebookEdit, Skill, the worktree tools and the tool of a stdio MCP server the CLI starts there. It needs a bundle built with `pnpm run build:bundle` from an installed Claude Code, no browser, and a machine with `bash`, `git` and ripgrep.
- `pnpm run e2e:remote-effects` runs the same bundle through the remote provider without and with each setting that acts only where the CLI has real programs, and compares what the machine and the model saw: the environment and the order of the stdio MCP servers it starts, how often the sign-in refresh command runs for two processes that ask at once, and whether a channel's message reaches the model.
- `pnpm run e2e:bundle-facts` checks, against a bundle built with `pnpm run build:bundle`, the facts about the CLI that some recorded limits in `packages/claude-runtime/env-vars-coverage.json` rest on, such as a variable the CLI lists as known and reads nowhere. It reports only whether each fact holds, never any text of the bundle.
- `pnpm run e2e:terminal-effects` starts interactive runs at the page's terminal and checks the settings that act on an interactive session: a case that shows a setting taking effect on the screen, the terminal's control sequences or the requests, a limit case that compares a run with the settings and one without them, and a case that shows a failure a recorded reason names. `TERMINAL_SLICE=from:to` runs the cases at those positions, as each CI job does, and `TERMINAL_WITHOUT=1` runs each effect case without its settings, which must then show nothing.
- CI runs typecheck, lint, format, tests and the Storybook build on the organisation's self-hosted runners.

## Running the tools in a VM or container

The CLI's tools run wherever the provider they are given runs. To put them in a VM, a container or any other sandbox, run `apps/sandbox-agent` inside it and point a remote provider at it; no VM is started, managed or addressed by anything here. What the sandbox supplies is an image with Node, `bash`, `git` and ripgrep (the Glob and Grep tools run it) and the agent, a way to reach the agent's port (or a pair of streams: `provider-remote` also carries the contract as one JSON message per line over any duplex stream, such as an ssh session's input and output), and the token in `SANDBOX_AGENT_TOKEN`.

Programs run in the background: a started program returns at once, its output is read by cursor, its input is written while it runs, a signal reaches it and everything it started, and the agent ends what a client started when that client disconnects. At most `--max-processes` programs are held at once, and output a client leaves unread past a bound is dropped and reported as dropped. The in-memory provider, which runs a program to completion inside the call that starts it, says so through its host information, and the CLI's background Bash then yields a finished program.

## Limits

- A message runs Claude Code in print mode (`-p`), one prompt per run, unless the Exact arguments toggle hands you the whole command (see What the page passes) or the Terminal toggle is on: then it starts interactive in a terminal the page draws (`@xterm/xterm`), with the renderer's native segmenter (`Bun.ant.CellSegmenter`) written in JavaScript in `packages/node-shims/src/bun/cell-segmenter.ts`. The transcript takes an interactive run's turns from the session records Claude Code writes: turn the Terminal toggle off to read them, and the next printed message continues that conversation. An interactive run ends at `/exit`, Stop or its time limit, and starts a conversation of its own rather than resuming the printed messages' one.
- No real shell, git, node or network inside the page: the CLI sees only the in-memory files under `/work`, and its requests leave through the browser's `fetch`, with only the Anthropic API relayed. Claude Code's own HTTP client sends through Node's `https`, which the shims do not provide, so what uses it (WebFetch's domain check among them) fails.
- No slash commands or permission prompts; edits are accepted automatically.
- A Claude Code release can import something the shims do not provide. The smoke test exists for that: such a release does not load, and the status says why.
