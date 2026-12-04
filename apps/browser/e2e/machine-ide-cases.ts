/**
 * The machine cases of the IDE link: in an interactive run on a sandbox agent with network enabled, the CLI finds an IDE extension by its lock file and connects to it over WebSocket (carried through `provider.net.connect`).
 */
import path from "node:path";
import type { MachineCase, MachineDirs, MachineView } from "./machine-cases.ts";
import { startIdeExtension } from "./machine-ide.ts";
import { machineText, script } from "./machine-support.ts";

/** How long the interactive prompt stays open after startup for the IDE WebSocket handshake to settle. */
const IDE_CONNECT_SETTLE_MS = 3_000;

/** Whether the stand-in IDE extension saw an authenticated connection that ran the MCP initialize handshake. */
function ideConnected(view: Readonly<MachineView>): string | undefined {
  return view.serverLog.some((line) => line.startsWith("connected auth=true")) &&
    view.serverLog.includes("method initialize")
    ? `the IDE extension saw: ${view.serverLog.join("; ")}`
    : undefined;
}

export const IDE_CASES: readonly MachineCase[] = [
  {
    kind: "effect",
    covers: ["--ide"],
    given: {
      network: true,
      servers: async ({ dirs }) => startIdeExtension(dirs),
      terminal: { steps: [{ kind: "pause", ms: IDE_CONNECT_SETTLE_MS }] },
    },
    setting: { flags: "--ide" },
    shows: ideConnected,
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_AUTO_CONNECT_IDE"],
    given: {
      network: true,
      servers: async ({ dirs }) => startIdeExtension(dirs),
      terminal: { steps: [{ kind: "pause", ms: IDE_CONNECT_SETTLE_MS }] },
    },
    setting: { env: "CLAUDE_CODE_AUTO_CONNECT_IDE=1" },
    shows: ideConnected,
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_IDE_HOST_OVERRIDE"],
    // Without the override the CLI connects to 127.0.0.1; with it, the WebSocket handshake targets the overridden host name.
    given: {
      network: true,
      flags: "--ide",
      servers: async ({ dirs }) => startIdeExtension(dirs),
      terminal: { steps: [{ kind: "pause", ms: IDE_CONNECT_SETTLE_MS }] },
    },
    setting: { env: "CLAUDE_CODE_IDE_HOST_OVERRIDE=localhost" },
    shows: (view: Readonly<MachineView>): string | undefined =>
      view.serverLog.some((line) => line.startsWith("connected auth=true host=localhost:")) &&
      view.serverLog.includes("method initialize")
        ? `the IDE extension saw host override: ${view.serverLog.join("; ")}`
        : undefined,
  },
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_IDE_SKIP_VALID_CHECK"],
    // The lock file names another folder than the session's working directory; skipping the validity check lets the CLI link to it anyway.
    given: {
      network: true,
      flags: "--ide",
      servers: async ({ dirs }) =>
        startIdeExtension(dirs, { workspaceFolders: () => ["/other/unrelated/workspace"] }),
      terminal: { steps: [{ kind: "pause", ms: IDE_CONNECT_SETTLE_MS }] },
    },
    setting: { env: "CLAUDE_CODE_IDE_SKIP_VALID_CHECK=1" },
    shows: ideConnected,
  },
  {
    kind: "limit",
    names: ["CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL"],
    // Running inside a VS Code terminal with `code` on PATH and no extension lock file invokes `code --help` (and never `--install-extension`) identically with the variable set and without it.
    given: {
      network: true,
      prepare: (dirs: Readonly<MachineDirs>): void => {
        script(
          path.join(dirs.bin, "code"),
          `#!/bin/sh\necho "$*" >> ${JSON.stringify(path.join(dirs.root, "code.log"))}\nexit 0\n`,
        );
      },
      env: "TERM_PROGRAM=vscode\nVSCODE_IPC_HOOK_CLI=/tmp/vscode-ipc-probe.sock",
      terminal: { steps: [{ kind: "pause", ms: IDE_CONNECT_SETTLE_MS }] },
    },
    setting: { env: "CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL=1" },
    observe: ({ dirs }: Readonly<MachineView>): string => {
      const calls = machineText(path.join(dirs.root, "code.log"))
        .trim()
        .split("\n")
        .filter((line) => line !== "");

      return calls.length === 0 ? "code was not invoked" : `code invoked with: ${calls.join("; ")}`;
    },
  },
];
