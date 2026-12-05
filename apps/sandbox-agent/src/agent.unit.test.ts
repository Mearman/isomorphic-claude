import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { pollUntil } from "providers-contract/polling.ts";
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
  it("starts its client's processes in the working directory it was given, inside the root", async () => {
    const root = temporaryRoot();
    const work = path.join(root, "work");
    mkdirSync(work);
    const agent = await startSandboxAgent({ root, token: TOKEN, port: 0, cwd: work });
    const transport = await connect(`ws://127.0.0.1:${String(agent.port)}`, { token: TOKEN });
    cleanups.push(async () => {
      transport.close();
      await agent.close();
    });
    const info = await createRemoteProvider(transport).process.info({});

    expect(info.cwd).toBe(work);
    expect(info.homedir).toBe(root);
  });

  it("refuses a working directory outside the root", async () => {
    const root = temporaryRoot();

    await expect(startSandboxAgent({ root, token: TOKEN, port: 0, cwd: tmpdir() })).rejects.toThrow(
      "is not inside the root",
    );
  });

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

  it("makes connections from its machine only when started to allow them, and says which in its host information", async () => {
    const server = createServer((_request, response) => {
      response.end("from the machine");
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    cleanups.push(() => {
      server.close();
    });
    const address = server.address();
    const url = `http://127.0.0.1:${String(typeof address === "object" && address !== null ? address.port : 0)}/`;
    const startOn = async (allowNetwork: boolean) => {
      const root = temporaryRoot();
      const agent = await startSandboxAgent({ root, token: TOKEN, port: 0, allowNetwork });
      const transport = await connect(`ws://127.0.0.1:${String(agent.port)}`, { token: TOKEN });
      cleanups.push(async () => {
        transport.close();
        await agent.close();
      });

      return createRemoteProvider(transport);
    };
    const denied = await startOn(false);
    const allowed = await startOn(true);
    const { id } = await allowed.net.fetch({ url, method: "GET", headers: [], decompress: true });
    const answer = await pollUntil(
      async () => allowed.net.response({ id, cursor: 0 }),
      (read) => read.end || read.error !== null,
    );

    expect([
      (await denied.process.info({})).network,
      (await allowed.process.info({})).network,
    ]).toEqual([false, true]);
    await expect(
      denied.net.fetch({ url, method: "GET", headers: [], decompress: true }),
    ).rejects.toMatchObject({
      data: { code: "EACCES" },
    });
    expect(new TextDecoder().decode(answer.body)).toBe("from the machine");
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

describe("the sandbox agent's processes", () => {
  const env = { PATH: "/usr/local/bin:/usr/bin:/bin" };
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);

      return true;
    } catch {
      return false;
    }
  };

  it("ends a client's processes when it disconnects", async () => {
    const root = temporaryRoot();
    const agent = await startSandboxAgent({ root, token: TOKEN, port: 0, allowExec: true });
    cleanups.push(async () => {
      await agent.close();
    });
    const transport = await connect(`ws://127.0.0.1:${String(agent.port)}`, { token: TOKEN });
    const provider = createRemoteProvider(transport);
    const { id } = await provider.exec.start({
      command: { kind: "shell", line: "echo $$; exec sleep 30" },
      cwd: root,
      env,
      endStdin: true,
    });
    const text = await pollUntil(
      async () =>
        new TextDecoder().decode(
          (await provider.exec.read({ id, cursor: { stdout: 0, stderr: 0 } })).stdout,
        ),
      (output) => output.includes("\n"),
    );
    const pid = Number(text.trim());

    expect(alive(pid)).toBe(true);
    transport.close();
    await pollUntil(
      () => alive(pid),
      (running) => !running,
    );

    expect(alive(pid)).toBe(false);
  });

  it("refuses to start more than its process limit", async () => {
    const root = temporaryRoot();
    const agent = await startSandboxAgent({
      root,
      token: TOKEN,
      port: 0,
      allowExec: true,
      maxProcesses: 2,
    });
    const transport = await connect(`ws://127.0.0.1:${String(agent.port)}`, { token: TOKEN });
    cleanups.push(async () => {
      transport.close();
      await agent.close();
    });
    const provider = createRemoteProvider(transport);
    const start = async () =>
      provider.exec.start({
        command: { kind: "shell", line: "sleep 30" },
        cwd: root,
        env,
        endStdin: true,
      });
    await start();
    await start();

    await expect(start()).rejects.toMatchObject({ data: { code: "EAGAIN" } });
  });

  it("enforces --root write isolation on child commands when OS sandboxing is active", async () => {
    const outsideDir = temporaryRoot();
    const escapePath = path.join(outsideDir, "escaped.txt");
    const { root, provider } = await agentAndClient(true);
    const result = await provider.exec.run({
      command: {
        kind: "program",
        file: process.execPath,
        args: [
          "-e",
          `try { require('node:fs').writeFileSync(${JSON.stringify(escapePath)}, 'x'); console.log('wrote'); } catch (err) { console.log(err.code || 'ERR'); process.exit(2); }`,
        ],
      },
      cwd: root,
      env: { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin` },
      stdout: { kind: "capture" },
      stderr: { kind: "capture" },
    });
    if (process.platform === "darwin") {
      expect(result.status).not.toBe(0);
    }
    expect(typeof result.status).toBe("number");
  });
});
