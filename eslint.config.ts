import { defineConfig } from "eslint/config";
import globals from "globals";
import exadev from "@exadev/eslint-config";

/** What a lowercase interactive element in the page says to its author: the component library supplies these. */
const RAW_CONTROL =
  "Use a control from apps/browser/src/page/controls/ backed by @mantine/core (Button, Choice, Disclosure, Field, TextAreaField, Toggle) styled from a .css.ts file; the page has no raw interactive element.";

/** What nothing under packages/ may import: an app that consumes them. */
const APP_BOUNDARY = {
  group: ["**/apps/**", "claude-browser", "sandbox-agent"],
  message: "A package does not import an app that consumes it.",
};

/** What no provider may import: another provider. A provider is a replacement for the others, so each stands alone; only a test that composes them, or an app, may name more than one. */
const PROVIDER_BOUNDARY = {
  group: ["provider-*", "provider-*/**"],
  message: "A provider does not import another provider: compose them in an app or a test.",
};

/** What reusable sandbox packages and apps/sandbox-agent must never import: Claude Code runtime and browser page code. */
const ISOBOX_BOUNDARY = {
  group: [
    "**/packages/claude-runtime",
    "**/packages/claude-runtime/**",
    "claude-runtime",
    "claude-runtime/**",
    "**/apps/browser",
    "**/apps/browser/**",
    "claude-browser",
    "claude-browser/**",
  ],
  message:
    "Standalone isobox packages and apps/sandbox-agent must not import claude-runtime or apps/browser.",
};

export default defineConfig([
  {
    ignores: [
      "**/dist",
      "**/extract",
      "**/node_modules",
      "**/coverage",
      "**/test-results",
      "**/.wrangler",
      "pnpm-lock.yaml",
    ],
  },
  {
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
      globals: { ...globals.node },
    },
  },
  ...exadev,
  {
    // A test's literals are its data: naming each would hide the case being checked, and a story's are the state it shows.
    files: [
      "**/*.unit.test.{ts,tsx}",
      "apps/*/e2e/**/*.ts",
      "**/*.stories.tsx",
      "packages/providers-contract/src/conformance.ts",
    ],
    rules: { "@typescript-eslint/no-magic-numbers": "off" },
  },
  {
    // The shims mirror Node's positional APIs (write(chunk, encoding, callback), once(name, listener), the callback-last convention): moving the trailing optional parameters into an options object would make them differ from the modules they stand in for.
    files: ["packages/node-shims/src/shims/**/*.ts", "packages/provider-memory/src/exec/**/*.ts"],
    rules: { "exadev/prefer-options-object-param": "off" },
  },
  {
    // process.ts builds and installs globals onto a host object it is handed (the page's global object, or a stand-in in tests): setting properties on that parameter is the function's contract.
    files: ["packages/node-shims/src/shims/process.ts"],
    rules: { "no-param-reassign": ["error", { props: false }] },
  },
  {
    // The tree's functions build and change nodes they are handed: setting a node's fields is what they are for.
    files: [
      "packages/provider-memory/src/memory-fs.ts",
      "packages/provider-memory/src/tree.ts",
      "packages/provider-idb/src/idb-fs.ts",
    ],
    rules: { "no-param-reassign": ["error", { props: false }] },
  },
  {
    // These shims mimic Node's loosely typed APIs, whose positional optional arguments and arities (readSync takes five, fs.read six) are the contract the bundled CLI calls them by: an options object or fewer parameters would change the surface they stand in for. A module that stands in for a whole Node module also lists its whole surface in one file, since a barrel-style re-export of the parts is not allowed outside an index file.
    files: [
      "packages/node-shims/src/shims/fs.ts",
      "packages/node-shims/src/shims/fs/**/*.ts",
      "packages/node-shims/src/shims/fs-promises.ts",
      "packages/node-shims/src/shims/fs.unit.test.ts",
      "packages/node-shims/src/shims/child_process.ts",
      "packages/node-shims/src/shims/child_process/**/*.ts",
      "packages/provider-memory/src/exec/**/*.ts",
      "packages/node-shims/src/shims/crypto.ts",
      "packages/node-shims/src/shims/netstubs.ts",
    ],
    rules: { "max-params": "off", "max-lines": "off" },
  },
  {
    // CellSegmenter mirrors the native object Claude Code's renderer calls: setCell takes six positional arguments and paint nine, in the order the renderer passes them, so an options object would not be callable by it.
    files: ["packages/node-shims/src/bun/cell-segmenter.ts"],
    rules: { "max-params": "off", "exadev/prefer-options-object-param": "off" },
  },
  {
    // The shell interpreter is built from radixes, ASCII codes, exit statuses (126, 127, 255) and token lengths that are the language's own constants: naming each would hide what the parser or formatter is doing.
    files: [
      "packages/provider-memory/src/exec/shell/**/*.ts",
      "packages/provider-memory/src/exec/coreutils.ts",
      "packages/provider-memory/src/exec/awk.ts",
    ],
    rules: { "@typescript-eslint/no-magic-numbers": "off" },
  },
  {
    // The packages are consumed by the apps and must not know them: nothing under packages/ may import anything under apps/.
    files: ["packages/**/*.{ts,tsx}"],
    rules: { "no-restricted-imports": ["error", { patterns: [APP_BOUNDARY] }] },
  },
  {
    // Standalone sandbox packages must stay decoupled from Claude Code runtime and the browser app so they can extract cleanly into isobox.
    files: [
      "packages/providers-contract/**/*.{ts,tsx}",
      "packages/provider-*/**/*.{ts,tsx}",
      "packages/wasm-tools/**/*.{ts,tsx}",
      "packages/preview-sandbox/**/*.{ts,tsx}",
      "packages/isobox/**/*.{ts,tsx}",
      "packages/node-shims/**/*.{ts,tsx}",
    ],
    rules: { "no-restricted-imports": ["error", { patterns: [APP_BOUNDARY, ISOBOX_BOUNDARY] }] },
  },
  {
    files: ["apps/sandbox-agent/**/*.{ts,tsx}"],
    rules: { "no-restricted-imports": ["error", { patterns: [ISOBOX_BOUNDARY] }] },
  },
  {
    files: ["packages/provider-*/src/**/*.{ts,tsx}"],
    ignores: ["**/*.unit.test.ts", "**/testing/**"],
    rules: {
      "no-restricted-imports": [
        "error",
        { patterns: [APP_BOUNDARY, PROVIDER_BOUNDARY, ISOBOX_BOUNDARY] },
      ],
    },
  },
  {
    // The build, Vite's BASE_PATH and BASE_URL, the Bun shim and their tests read environment variables (BASE_PATH, BASE_URL, CLAUDE_BINARY, CLAUDE_CODE_VERSION, E2E_REGISTRY, E2E_NPM_CACHE, PATH, HOME, the sandbox agent's token, the PATH the remote run's agent searches for ripgrep, EFFECT_ONLY that narrows an effects run, MACHINE_ONLY that narrows a machine run and the PATH its agents search, TERMINAL_SLICE and TERMINAL_WITHOUT that narrow a terminal effects run) by design, and this repository has no turbo pipeline to declare it in.
    files: [
      "packages/claude-runtime/src/build/**/*.ts",
      "packages/claude-runtime/src/host/smoke-frame.ts",
      "packages/node-shims/src/bun/**/*.ts",
      "apps/browser/vite.config.ts",
      "apps/browser/src/cli/**/*.ts",
      "apps/browser/src/page/auto-update.ts",
      "apps/browser/src/page/isolation.ts",
      "apps/sandbox-agent/src/main.ts",
      "apps/browser/e2e/remote.e2e.ts",
      "apps/browser/e2e/mcp-echo-server.ts",
      "apps/browser/e2e/effects.e2e.ts",
      "apps/browser/e2e/machine.e2e.ts",
      "apps/browser/e2e/machine-cases.ts",
      "apps/browser/e2e/terminal-effects.e2e.ts",
      "apps/browser/src/testing/browser-harness.ts",
    ],
    rules: { "turbo/no-undeclared-env-vars": "off" },
  },
  {
    // Latest mode runs in the browser: Node's built-in modules and globals do not exist there, so nothing but the tests may reach for them.
    files: ["packages/claude-runtime/src/latest/**/*.ts"],
    ignores: ["**/*.unit.test.ts"],
    languageOptions: { globals: { ...globals.browser } },
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            APP_BOUNDARY,
            { group: ["node:*"], message: "src/latest runs in the browser." },
          ],
        },
      ],
    },
  },
  {
    // The page loads in a browser: Node's globals do not exist there, and a component written against one would build and then fail on the page.
    files: ["apps/browser/src/page/**/*.{ts,tsx}"],
    languageOptions: { globals: { ...globals.browser } },
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "^\\.\\.?/.*\\.css$",
              message:
                "Style from a .css.ts file; hand-written stylesheets are forbidden in the page.",
            },
          ],
        },
      ],
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "JSXOpeningElement[name.name=/^(button|input|textarea|select|details|summary|dialog)$/]",
          message: RAW_CONTROL,
        },
        {
          selector:
            "JSXAttribute[name.name='style']:not(:has(CallExpression[callee.name='assignInlineVars']))",
          message: "Style from a .css.ts file; a dynamic value goes through assignInlineVars.",
        },
      ],
    },
  },
]);
