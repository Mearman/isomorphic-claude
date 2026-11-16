import { defineConfig } from "eslint/config";
import globals from "globals";
import exadev from "@exadev/eslint-config";

/** What a lowercase interactive element in the page says to its author: the component library supplies these. */
const RAW_CONTROL =
  "Use a React Aria Components control (Button, TextField, TextArea, Disclosure, ToggleButton) styled from a .css.ts file; the page has no raw interactive element.";

/** What nothing under packages/ may import: the app that consumes the library. */
const LIBRARY_BOUNDARY = {
  group: [
    "**/src/page/**",
    "**/src/server/**",
    "**/src/cli/**",
    "**/e2e/**",
    "**/src/testing/browser-harness.ts",
    "browser-claude-code",
  ],
  message: "The library does not import the app that consumes it.",
};

export default defineConfig([
  {
    ignores: [
      "**/dist",
      "**/extract",
      "**/node_modules",
      "**/coverage",
      "**/test-results",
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
    files: ["**/*.unit.test.{ts,tsx}", "e2e/**/*.ts", "**/*.stories.tsx"],
    rules: { "@typescript-eslint/no-magic-numbers": "off" },
  },
  {
    // The shims mirror Node's positional APIs (write(chunk, encoding, callback), once(name, listener), the callback-last convention): moving the trailing optional parameters into an options object would make them differ from the modules they stand in for.
    files: ["packages/isomorphic-claude-code/src/shims/**/*.ts"],
    rules: { "exadev/prefer-options-object-param": "off" },
  },
  {
    // process.ts builds and installs globals onto a host object it is handed (the page's global object, or a stand-in in tests): setting properties on that parameter is the function's contract.
    files: ["packages/isomorphic-claude-code/src/shims/process.ts"],
    rules: { "no-param-reassign": ["error", { props: false }] },
  },
  {
    // These shims mimic Node's loosely typed APIs, whose positional optional arguments and arities (readSync takes five, fs.read six) are the contract the bundled CLI calls them by: an options object or fewer parameters would change the surface they stand in for. A module that stands in for a whole Node module also lists its whole surface in one file, since a barrel-style re-export of the parts is not allowed outside an index file.
    files: [
      "packages/isomorphic-claude-code/src/shims/fs.ts",
      "packages/isomorphic-claude-code/src/shims/fs/**/*.ts",
      "packages/isomorphic-claude-code/src/shims/fs-promises.ts",
      "packages/isomorphic-claude-code/src/shims/fs.unit.test.ts",
      "packages/isomorphic-claude-code/src/shims/child_process.ts",
      "packages/isomorphic-claude-code/src/shims/child_process/**/*.ts",
      "packages/isomorphic-claude-code/src/shims/crypto.ts",
      "packages/isomorphic-claude-code/src/shims/netstubs.ts",
    ],
    rules: { "max-params": "off", "max-lines": "off" },
  },
  {
    // The shell interpreter is built from radixes, ASCII codes, exit statuses (126, 127, 255) and token lengths that are the language's own constants: naming each would hide what the parser or formatter is doing.
    files: [
      "packages/isomorphic-claude-code/src/shims/child_process/shell/**/*.ts",
      "packages/isomorphic-claude-code/src/shims/child_process/coreutils.ts",
      "packages/isomorphic-claude-code/src/shims/child_process/awk.ts",
    ],
    rules: { "@typescript-eslint/no-magic-numbers": "off" },
  },
  {
    // The library is consumed by the app and must not know it: nothing under packages/ may import the page, the server, the CLI scripts, the browser harness or an e2e driver.
    files: ["packages/**/*.{ts,tsx}"],
    rules: { "no-restricted-imports": ["error", { patterns: [LIBRARY_BOUNDARY] }] },
  },
  {
    // The build, the Bun shim and their tests read the host environment (CLAUDE_BINARY, PATH, HOME) by design, and this repository has no turbo pipeline to declare it in.
    files: [
      "packages/isomorphic-claude-code/src/build/**/*.ts",
      "packages/isomorphic-claude-code/src/bun/**/*.ts",
      "src/cli/**/*.ts",
    ],
    rules: { "turbo/no-undeclared-env-vars": "off" },
  },
  {
    // Latest mode runs in the browser: Node's built-in modules and globals do not exist there, so nothing but the tests may reach for them.
    files: ["packages/isomorphic-claude-code/src/latest/**/*.ts"],
    ignores: ["**/*.unit.test.ts"],
    languageOptions: { globals: { ...globals.browser } },
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            LIBRARY_BOUNDARY,
            { group: ["node:*"], message: "src/latest runs in the browser." },
          ],
        },
      ],
    },
  },
  {
    // The page loads in a browser: Node's globals do not exist there, and a component written against one would build and then fail on the page.
    files: ["src/page/**/*.{ts,tsx}"],
    languageOptions: { globals: { ...globals.browser } },
    rules: {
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
