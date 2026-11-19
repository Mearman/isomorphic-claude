/**
 * Compares the two documentation pages with the committed manifest and exits non-zero when a variable or flag appears in one and not the other. Run on a schedule, because the pages change without a commit here.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { manifestSchema } from "./coverage.ts";
import { CLI_REFERENCE_URL, ENV_VARS_URL, envVarNames, flagNames } from "./docs-names.ts";

/** The fewest names a page must give before it is believed, so a page that failed to load never reads as full coverage. */
const MIN_ENV_VARS = 300;
const MIN_FLAGS = 60;

/** The text of a page, or a thrown error naming its address. */
async function fetchPage(url: string): Promise<string> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} answered ${String(response.status)}`);

  return response.text();
}

const manifest = manifestSchema.parse(
  JSON.parse(
    readFileSync(path.resolve(import.meta.dirname, "../../env-vars-coverage.json"), "utf8"),
  ),
);
const [envPage, cliPage] = await Promise.all([
  fetchPage(ENV_VARS_URL),
  fetchPage(CLI_REFERENCE_URL),
]);
const envs = envVarNames(envPage);
const flags = flagNames(envPage, cliPage);
if (envs.length < MIN_ENV_VARS || flags.length < MIN_FLAGS) {
  throw new Error(
    `the pages gave ${String(envs.length)} variables and ${String(flags.length)} flags`,
  );
}

const problems = [
  ...envs
    .filter((name) => !(name in manifest.envVars))
    .map((name) => `new variable on the page: ${name}`),
  ...flags
    .filter((name) => !(name in manifest.flags))
    .map((name) => `new flag on the page: ${name}`),
  ...Object.keys(manifest.envVars)
    .filter((name) => !envs.includes(name))
    .map((name) => `variable no longer on the page: ${name}`),
  ...Object.keys(manifest.flags)
    .filter((name) => !flags.includes(name))
    .map((name) => `flag no longer on the page: ${name}`),
];
for (const problem of problems) process.stdout.write(`${problem}\n`);
process.exitCode = problems.length === 0 ? 0 : 1;
