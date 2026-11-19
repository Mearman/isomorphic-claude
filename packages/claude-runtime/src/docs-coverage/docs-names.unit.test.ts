import { describe, expect, it } from "vitest";
import { envVarNames, flagNames } from "./docs-names.ts";

const ENV_PAGE = `
<table><tr><td style="text-align:left"><code>DISABLE_TELEMETRY</code></td><td>Set to <code>1</code>. See <code>--bare</code> and <code>--max-turns 3</code>.</td></tr>
<tr><td><code>ANTHROPIC_API_KEY</code></td><td>The key.</td></tr>
<tr><td><code>DISABLE_TELEMETRY</code></td><td>Repeated.</td></tr>
<tr><td><code>NOT_FIRST_CELL_ONLY</code> text</td><td>x</td></tr></table>
<p>Mentioned in prose only: <code>PROSE_ONLY_NAME</code></p>`;

const CLI_PAGE = `
<tr><td><code>claude -p "query"</code></td><td>Print.</td></tr>
<tr><td><code>--add-dir</code></td><td>Add dirs.</td></tr>
<tr><td><code>-p, --print</code></td><td>Print and exit.</td></tr>
<tr><td><code>--model &lt;name&gt;</code></td><td>Model.</td></tr>
<tr><td><code>--allowedTools</code></td><td>Tools.</td></tr>`;

describe("envVarNames", () => {
  it("takes the name in the first cell of each row, sorted and once", () => {
    expect(envVarNames(ENV_PAGE)).toEqual(["ANTHROPIC_API_KEY", "DISABLE_TELEMETRY"]);
  });

  it("finds none in a page without the tables, so a failed fetch is not read as full coverage", () => {
    expect(envVarNames("<html></html>")).toEqual([]);
  });
});

describe("flagNames", () => {
  it("takes the long names of the cli-reference rows and the flags the env-vars page names in code", () => {
    expect(flagNames(ENV_PAGE, CLI_PAGE)).toEqual([
      "--add-dir",
      "--allowedTools",
      "--bare",
      "--max-turns",
      "--model",
      "--print",
    ]);
  });
});
