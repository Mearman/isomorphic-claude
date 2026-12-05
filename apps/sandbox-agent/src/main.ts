/**
 * Starts the sandbox agent from the command line: `node src/main.ts --root <dir> [--port <n>] [--host <address>] [--allow-exec] [--allow-net] [--max-processes <n>] [--cwd <dir inside the root>]`, with the token in the `SANDBOX_AGENT_TOKEN` environment variable (never an argument, which any process on the machine can read). Prints one JSON line, `{"port": <n>}`, once it is listening, and stops on SIGINT or SIGTERM.
 */
import { parseArgs } from "node:util";
import type { OsSandboxMode } from "provider-node/os-sandbox.ts";
import { startSandboxAgent } from "./agent.ts";

function parseSandboxMode(raw: string | undefined): OsSandboxMode {
  if (raw === undefined || raw === "auto" || raw === "required" || raw === "off") {
    return raw ?? "auto";
  }
  throw new Error(`--sandbox must be auto, required, or off (got '${raw}')`);
}

const { values } = parseArgs({
  options: {
    root: { type: "string" },
    port: { type: "string", default: "0" },
    host: { type: "string" },
    "allow-exec": { type: "boolean", default: false },
    "allow-net": { type: "boolean", default: false },
    "max-processes": { type: "string" },
    cwd: { type: "string" },
    sandbox: { type: "string", default: "auto" },
    "allow-read": { type: "string", multiple: true },
  },
});
const token = process.env["SANDBOX_AGENT_TOKEN"] ?? "";
if (values.root === undefined) throw new Error("--root is required");

const running = await startSandboxAgent({
  root: values.root,
  token,
  port: Number(values.port),
  ...(values.host === undefined ? {} : { host: values.host }),
  allowExec: values["allow-exec"],
  allowNetwork: values["allow-net"],
  sandbox: parseSandboxMode(values.sandbox),
  ...(values["allow-read"] === undefined ? {} : { allowRead: values["allow-read"] }),
  ...(values["max-processes"] === undefined
    ? {}
    : { maxProcesses: Number(values["max-processes"]) }),
  ...(values.cwd === undefined ? {} : { cwd: values.cwd }),
});
console.log(JSON.stringify({ port: running.port }));
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void running.close().then(() => {
      process.exit(0);
    });
  });
}
