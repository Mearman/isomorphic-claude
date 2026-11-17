import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createRemoteProvider } from "provider-remote/client.ts";
import { connect } from "provider-remote/websocket-transport.ts";
import { startSandboxAgent } from "./agent.ts";

const TOKEN = "a throwaway test token";
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  await Promise.all(
    cleanups
      .splice(0)
      .reverse()
      .map(async (cleanup) => cleanup()),
  );
});

/** A real directory removed afterwards. */
function temporaryRoot(): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "sandbox-agent-")));
  cleanups.push(() => {
    rmSync(root, { recursive: true, force: true });
  });

  return root;
}

/** An agent over a fresh root and a client connected to it. */
async function agentAndClient(allowExec: boolean) {
  const root = temporaryRoot();
  const agent = await startSandboxAgent({ root, token: TOKEN, port: 0, allowExec });
  const transport = await connect(`ws://127.0.0.1:${String(agent.port)}`, { token: TOKEN });
  cleanups.push(async () => {
    transport.close();
    await agent.close();
  });

  return { root, agent, provider: createRemoteProvider(transport) };
}

describe("the sandbox agent", () => {
  it("writes into the real root for a connected client and refuses a path outside it", async () => {
    const { root, provider } = await agentAndClient(false);
    const inside = path.join(root, "hello.txt");

    await provider.fs.writeFile({ path: inside, data: new TextEncoder().encode("hi"), flag: "w" });

    expect(readFileSync(inside, "utf8")).toBe("hi");
    await expect(provider.fs.readFile({ path: "/etc/hostname" })).rejects.toMatchObject({
      data: { code: "EACCES" },
    });
  });

  it("runs programs only when started to allow them", async () => {
    const request = (root: string) =>
      ({
        command: { kind: "shell", line: "printf ok" },
        cwd: root,
        env: {},
        stdout: { kind: "capture" },
        stderr: { kind: "capture" },
      }) as const;
    const denied = await agentAndClient(false);
    const allowed = await agentAndClient(true);

    await expect(denied.provider.exec.run(request(denied.root))).rejects.toBeDefined();
    const result = await allowed.provider.exec.run(request(allowed.root));
    expect(new TextDecoder().decode(result.stdout)).toBe("ok");
  });

  it("refuses to start without a token, and a client with the wrong one", async () => {
    const root = temporaryRoot();
    await expect(startSandboxAgent({ root, token: "", port: 0 })).rejects.toThrow("token");
    const agent = await startSandboxAgent({ root, token: TOKEN, port: 0 });
    cleanups.push(async () => {
      await agent.close();
    });

    await expect(
      connect(`ws://127.0.0.1:${String(agent.port)}`, { token: "wrong" }),
    ).rejects.toMatchObject({ data: { code: "EACCES" } });
  });
});
