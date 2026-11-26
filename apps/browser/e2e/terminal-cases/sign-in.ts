import type { TerminalStep, TerminalView } from "../terminal-run.ts";
import type { TerminalCase } from "./types.ts";

/** The MCP server the OAuth cases sign in to: one tool, guarded by an OAuth sign-in on the mock. */
const OAUTH_MCP = {
  tools: [{ name: "probe_tool", description: "A tool behind a sign-in.", output: "signed-in-ok" }],
  oauth: { accessToken: "mock-mcp-access-token" },
};

/** The callback ports the OAuth cases name: free ports above the ephemeral range's start that nothing else in the scripts takes. */
const ENV_CALLBACK_PORT = 45_681;
const FLAG_CALLBACK_PORT = 45_682;

/** Signs in to the configured MCP server from /mcp: the server's view, Authenticate, then the browser's part of the sign-in. */
const SIGN_IN_TO_MCP: TerminalStep = {
  kind: "follow",
  text: "/mcp",
  keys: ["Enter", "Enter", "Enter"],
  shows: /Waiting for you to sign in/u,
  link: /(http:\/\/127\.0\.0\.1:\d+\/mcp-oauth\/authorize\?\S+)/u,
  waitFor: /✘|✔|Authenticated|connected/u,
  capture: "signed-in",
};

/** What the OAuth cases see: the sign-in asked to be sent back to the CLI on `port`, and the CLI's own listener there answered the redirect through the page server's loopback bridge. */
function signedInAt(
  { requests, screens }: Readonly<TerminalView>,
  port: number,
): string | undefined {
  const asked = requests.find((request) => request.url.includes("/mcp-oauth/authorize"));
  const backTo =
    asked === undefined
      ? undefined
      : new URL(asked.url, "http://mock").searchParams.get("redirect_uri");

  return backTo === `http://localhost:${String(port)}/callback` &&
    (screens["signed-in-callback"] ?? "").startsWith("answered")
    ? `the sign-in came back to the CLI's listener on ${String(port)}`
    : undefined;
}

/** What `claude auth login` asks once it has printed the address to sign in at. */
const SIGN_IN_PROMPT = /Paste code here if prompted/u;

/** A screen's text with the line breaks the terminal put where a long line wrapped taken out, so an address that wrapped reads whole. */
function unwrapped(screen: string): string {
  return screen.replaceAll("\n", "");
}

/** The terminal cases of Claude Code's own sign-ins: `claude auth login`'s address, then the OAuth sign-in of an MCP server, which run last because the servers they add stay in the CLI's configuration. */
export const SIGN_IN_TERMINAL_CASES: readonly TerminalCase[] = [
  {
    kind: "effect",
    covers: ["CLAUDE_CODE_FULL_SIGN_IN_LINK"],
    // `claude auth login` in exact mode prints the address to sign in at and waits for the code pasted back; the shortened link it prints by default carries none of the sign-in's parameters.
    exact: true,
    flags: "auth login",
    env: "CLAUDE_CODE_FULL_SIGN_IN_LINK=1",
    stopAt: SIGN_IN_PROMPT,
    shows: ({ screens }) =>
      unwrapped(screens["first"] ?? "").includes("response_type=code")
        ? "the sign-in link printed in full"
        : undefined,
  },
  // An MCP server an OAuth sign-in guards: /mcp signs in to it, the CLI listens for the sign-in's redirect and shows the address to sign in at, and the case does the browser's part. These two run last: the servers they add stay in the CLI's configuration.
  {
    kind: "effect",
    covers: ["MCP_OAUTH_CALLBACK_PORT"],
    mock: { mcp: OAUTH_MCP },
    commands: [`mcp add --transport http probe-oauth-env {mockUrl}/mcp`],
    env: `MCP_OAUTH_CALLBACK_PORT=${String(ENV_CALLBACK_PORT)}`,
    steps: [SIGN_IN_TO_MCP],
    shows: (view) => signedInAt(view, ENV_CALLBACK_PORT),
  },
  {
    kind: "effect",
    covers: ["--callback-port"],
    mock: { mcp: OAUTH_MCP },
    commands: [
      "mcp remove probe-oauth-env",
      `mcp add --transport http --callback-port ${String(FLAG_CALLBACK_PORT)} probe-oauth-flag {mockUrl}/mcp`,
    ],
    commandsWithout: [
      "mcp remove probe-oauth-env",
      "mcp add --transport http probe-oauth-flag {mockUrl}/mcp",
    ],
    steps: [SIGN_IN_TO_MCP],
    shows: (view) => signedInAt(view, FLAG_CALLBACK_PORT),
  },
];
