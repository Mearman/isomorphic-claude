import type { SyntheticModule } from "../build/synthetic-binary.ts";

/** The text asset the synthetic program embeds and prints in front of every reply. */
export const SYNTHETIC_BANNER = "synthetic-cli";

/** The file the synthetic program writes through the shimmed file system, so a test can see the program ran on the shims. */
export const SYNTHETIC_OUTPUT_FILE = "/work/synthetic.txt";

/** The Bun loader value of a text file. */
const TEXT_LOADER = 13;

const ARGS = `export function parseArgs(argv) {
  const parsed = { version: false, prompt: "", model: "mock" };
  for (let at = 0; at < argv.length; at += 1) {
    if (argv[at] === "--version") parsed.version = true;
    else if (argv[at] === "-p") parsed.prompt = argv[++at] ?? "";
    else if (argv[at] === "--model") parsed.model = argv[++at] ?? parsed.model;
  }
  return parsed;
}
`;

const CLIENT = `export async function complete(baseUrl, model, prompt) {
  const response = await fetch(baseUrl + "/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": "synthetic" },
    body: JSON.stringify({
      model,
      max_tokens: 64,
      stream: false,
      tools: [{ name: "noop", description: "does nothing", input_schema: { type: "object", properties: {} } }],
      messages: [{ role: "user", content: prompt }],
    }),
  });
  const reply = await response.json();
  return reply.content.filter((block) => block.type === "text").map((block) => block.text).join("");
}
`;

/** The entry: a small program that talks to the Messages API the way the real one does, built from several modules so the bundling has a graph to resolve. */
function entry(version: string): string {
  return `import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "./args.js";
import { complete } from "./client.js";
import banner from "./banner.txt";
const build = { VERSION:"${version}" };
const write = (line) => process.stdout.write(JSON.stringify(line) + "\\n");
async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.version) {
    process.stdout.write(build.VERSION + " (Claude Code)\\n");
    process.exit(0);
  }
  write({ type: "system", subtype: "init", session_id: "synthetic-session" });
  const reply = await complete(process.env.ANTHROPIC_BASE_URL, args.model, args.prompt);
  const text = banner.trim() + " " + build.VERSION + ": " + reply;
  fs.writeFileSync(path.join("/work", "synthetic.txt"), text);
  write({ type: "assistant", message: { content: [{ type: "text", text }] } });
  write({ type: "result", subtype: "success", is_error: false, duration_ms: 1, num_turns: 1, result: text });
  process.exit(0);
}
main();
export default build;
`;
}

/**
 * The modules of a synthetic Claude Code: it prints its version for `--version`, and otherwise reads its prompt from the arguments, asks the Messages API at `ANTHROPIC_BASE_URL` and prints the reply as stream-json lines, after writing it to a file through the shimmed file system. Nothing here is derived from Claude Code.
 * @param version - The version the program declares.
 * @returns The modules, entry first.
 */
export function syntheticCliModules(version: string): readonly SyntheticModule[] {
  return [
    { name: "/$bunfs/root/cli", contents: entry(version) },
    { name: "/$bunfs/root/args.js", contents: ARGS },
    { name: "/$bunfs/root/client.js", contents: CLIENT },
    { name: "/$bunfs/root/banner.txt", contents: `${SYNTHETIC_BANNER}\n`, loader: TEXT_LOADER },
  ];
}
