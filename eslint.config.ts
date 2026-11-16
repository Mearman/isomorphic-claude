import { defineConfig } from "eslint/config";
import globals from "globals";
import exadev from "@exadev/eslint-config";

/** What a lowercase interactive element in the page says to its author: the component library supplies these. */
const RAW_CONTROL =
  "Use a React Aria Components control (Button, TextField, TextArea, Disclosure, ToggleButton) styled from a .css.ts file; the page has no raw interactive element.";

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
    // A test's literals are its data: naming each would hide the case being checked.
    files: ["**/*.unit.test.{ts,tsx}", "e2e/**/*.ts"],
    rules: { "@typescript-eslint/no-magic-numbers": "off" },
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
