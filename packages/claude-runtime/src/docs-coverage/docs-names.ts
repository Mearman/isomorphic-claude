/** The page that lists the environment variables Claude Code reads. */
export const ENV_VARS_URL = "https://code.claude.com/docs/en/env-vars";
/** The page that lists the command-line flags Claude Code takes. */
export const CLI_REFERENCE_URL = "https://code.claude.com/docs/en/cli-reference";

const ENV_ROW = /<tr><td[^>]*><code>([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)<\/code><\/td>/gu;
const FLAG_IN_CODE = /<code>(--[A-Za-z][A-Za-z0-9-]+)(?:[ <][^<]*)?<\/code>/gu;
const FLAG_ROW = /<tr><td[^>]*><code>(-[^<]*)<\/code>/gu;
const FLAG_NAME = /(?<![\w-])(--[A-Za-z][A-Za-z0-9-]+)/gu;

/** Every capture group 1 of `pattern` in `text`. */
function firsts(pattern: Readonly<RegExp>, text: string): string[] {
  return [...text.matchAll(pattern)].flatMap((match) => (match[1] === undefined ? [] : [match[1]]));
}

/** The environment variable names in the first cell of each row of the env-vars page's tables, sorted and without repeats. */
export function envVarNames(envVarsPage: string): readonly string[] {
  return [...new Set(firsts(ENV_ROW, envVarsPage))].sort();
}

/** The flag names the two pages give: the long names in the first cell of each cli-reference row, and the flags the env-vars page names in code, sorted and without repeats. */
export function flagNames(envVarsPage: string, cliReferencePage: string): readonly string[] {
  const rows = firsts(FLAG_ROW, cliReferencePage).join(" ");

  return [...new Set([...firsts(FLAG_IN_CODE, envVarsPage), ...firsts(FLAG_NAME, rows)])].sort();
}
